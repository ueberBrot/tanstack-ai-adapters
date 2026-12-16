import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import { pipe } from "effect/Function";
import type * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as UserDirectories from "effect/persistence/UserDirectories";
import * as Record from "effect/Record";
import * as Scope from "effect/Scope";

import { Authority } from "../net/authority.ts";
import { makeMasks } from "../net/masks.ts";
import { relayPort } from "../net/reservedPorts.ts";
import type { SharedProxy } from "../net/sharedProxy.ts";
import { fileCommandRunner, shell } from "../platform/fileCommand.ts";
import { expandHome, isRelativePattern } from "../platform/options.ts";
import type { SandboxConfig } from "../platform/options.ts";
import { Platform } from "../platform/platform.ts";
import type { SandboxRecord } from "../platform/record.ts";
import { RulesRefused } from "../platform/rules.ts";
import type { Network, ProfileInput } from "../platform/rules.ts";
import { BaseFolderMoved } from "../workspace/baseFolder.ts";
import type { BaseFolder } from "../workspace/baseFolder.ts";
import { outsideRemovedDir } from "../workspace/baseInDir.ts";
import { canonicalPath } from "../workspace/disk.ts";
import type { FileCommands } from "../workspace/files.ts";
import {
  folderIdentity,
  foldersOf,
  makeRoot,
  removeFolders,
} from "../workspace/folders.ts";
import type { SandboxAccess } from "../workspace/folders.ts";
import {
  addedWriteFolders,
  isWithin,
  isWithinOnDisk,
  makeWorkspacePaths,
} from "../workspace/paths.ts";
import { removeRecorded, resumableRecord } from "../workspace/recorded.ts";
import { makeFolderWatch } from "../workspace/watch.ts";
import { startCommand } from "./command.ts";
import type { CommandRunner, CommandSettings } from "./command.ts";
import { keptHostVariables } from "./environment.ts";
import { writeTrustFile } from "./trust.ts";

class FolderSetupFailed extends Data.TaggedError("FolderSetupFailed")<{
  readonly provider: string;
  readonly root: string;
  readonly stderr: string;
}> {
  override get message() {
    return `${this.provider}: cannot set up the folders of ${JSON.stringify(this.root)}: ${this.stderr.trim()}`;
  }
}

const refuseDenied = Effect.fnUntraced(function* checkDenied(
  unreadable: readonly string[],
  own: readonly string[]
) {
  const path = yield* Path.Path;
  const platform = yield* Platform;

  for (const denied of unreadable) {
    const folder = own.find((at) => isWithinOnDisk(platform, path, denied, at));

    if (folder !== undefined) {
      yield* new RulesRefused({
        message: `${platform.name}: ${JSON.stringify(denied)} in secrets.deny.files holds ${JSON.stringify(folder)}, a folder of the sandbox, so no command could use it: deny a folder further below, or choose another baseDir or dir`,
      });
    }
  }
});

const prepareScript = [
  'target="$1"; link="$2"; shift 2',
  'mkdir -p -- "$@" || exit 1',
  'if [ -n "$target" ] && [ ! -e "$link" ] && [ ! -L "$link" ]; then ln -s -- "$target" "$link"; fi',
  "exit 0",
].join("\n");

const prepareFolders = Effect.fnUntraced(function* prepare(
  { home, root, temp, workspace }: Effect.Success<ReturnType<typeof foldersOf>>,
  keychain: boolean,
  isNew: boolean
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directories = yield* UserDirectories.UserDirectories;
  const platform = yield* Platform;

  const library = path.join(home, "Library");
  const inRoot = isWithin(path, root, workspace);

  const keychains = keychain
    ? path.join(yield* directories.home, "Library", "Keychains")
    : "";

  const prepareInRoot = fileCommandRunner(
    platform.fileCommand({
      folders: [root],
      linkFree: [],
      pinned: [root],
      unreadable: [],
    }),
    "/"
  );

  const prepared = yield* prepareInRoot(
    shell(prepareScript, [
      keychains,
      path.join(library, "Keychains"),
      temp,
      library,
      ...(inRoot && isNew ? [workspace] : []),
    ])
  );

  if (prepared.exitCode !== 0) {
    return yield* Effect.fail(
      new FolderSetupFailed({
        provider: platform.name,
        stderr: prepared.stderr,
        root,
      })
    );
  }

  if (!inRoot && isNew) {
    yield* fs.makeDirectory(workspace, { recursive: true });
  }

  return {
    home,
    temp,
    workspace: inRoot ? workspace : yield* fs.realPath(workspace),
  };
});

const hostVariables = (names: readonly string[]) =>
  Effect.all(
    Record.fromIterableWith(names, (name) => [
      name,
      Config.option(Config.String(name)),
    ])
  ).pipe(Effect.map(Record.getSomes));

const preparedConfig = Effect.fnUntraced(function* prepareConfig(
  config: SandboxConfig
) {
  const directories = yield* UserDirectories.UserDirectories;
  const platform = yield* Platform;

  yield* platform.check;

  return expandHome(config, yield* directories.home);
});

const offline = { _tag: "Offline" } satisfies Network;

const proxyNetwork = (
  address: NetAddress.SocketAddress,
  localBinding: boolean,
  bridgePorts: () => readonly number[]
) =>
  (address._tag === "UnixPathAddress"
    ? {
        _tag: "Proxy",
        port: relayPort,
        relay: { socket: address.path, bridgePorts },
        localBinding,
      }
    : { localBinding, _tag: "Proxy", port: address.port }) satisfies Network;

export type Place =
  | {
      readonly _tag: "New";
      readonly access: SandboxAccess;
      readonly base: BaseFolder;
    }
  | {
      readonly _tag: "Existing";
      readonly record: SandboxRecord;
    };

const rollBack = (root: string, exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit)
    ? removeFolders([root]).pipe(
        Effect.andThen(
          Platform.pipe(Effect.flatMap(({ record }) => record.remove(root)))
        ),
        Effect.ignore
      )
    : Effect.void;

const newRoot = Effect.fnUntraced(function* makeRootInBase(
  config: SandboxConfig,
  base: BaseFolder
) {
  const path = yield* Path.Path;
  const pinned = yield* outsideRemovedDir(config, yield* base());

  const root = yield* Effect.acquireRelease(makeRoot(pinned), rollBack);

  if (path.dirname(root) !== pinned) {
    return yield* new BaseFolderMoved({
      base: pinned,
      provider: (yield* Platform).name,
    });
  }

  return root;
});

const identityOf = (folder: string) =>
  Effect.flatMap(folderIdentity(folder), Effect.fromOption);

const placeFolders = Effect.fnUntraced(function* placeSandbox(
  config: SandboxConfig,
  access: SandboxAccess,
  place: Place
) {
  if (place._tag === "Existing") {
    const { record } = place;

    const prepared = yield* prepareFolders(
      yield* foldersOf(record.root, Option.some(record.workspace)),
      config.keychain,
      false
    );

    return { ...prepared, record, root: record.root };
  }

  const root = yield* newRoot(config, place.base);

  const prepared = yield* prepareFolders(
    yield* foldersOf(root, config.dir),
    config.keychain,
    true
  );

  const record = {
    ...access,
    mount: Option.isSome(config.dir) ? "Direct" : "Clone",
    removeOnDestroy: config.removeOnDestroy,
    root,
    rootFolder: yield* identityOf(root),
    workspace: prepared.workspace,
    workspaceFolder: yield* identityOf(prepared.workspace),
  } satisfies SandboxRecord;

  yield* (yield* Platform).record.write(record);

  return { ...prepared, record, root };
});

export const makeSandbox = Effect.fnUntraced(function* createSandbox(
  options: SandboxConfig,
  proxy: SharedProxy["Service"],
  place: Place
) {
  const scope = yield* Scope.make("sequential");

  const authority = yield* Authority;
  const masks = makeMasks(options.mask);

  const bridgePorts = new Set<number>();
  const openBridgePorts = () => [...bridgePorts];

  return yield* Effect.gen(function* attachThenBuild() {
    const platform = yield* Platform;

    const config = yield* preparedConfig(options);

    const access = place._tag === "New" ? place.access : place.record;

    const network = access.network
      ? yield* proxy
          .attach(
            {
              ...options.policy,
              bridgePorts: openBridgePorts,
              masking: { identityOf: authority.identityOf, masks },
            },
            yield* platform.listener
          )
          .pipe(
            Effect.map((channel) =>
              proxyNetwork(
                channel.address,
                options.localBinding,
                openBridgePorts
              )
            )
          )
      : offline;

    const { home, record, root, temp, workspace } = yield* placeFolders(
      config,
      access,
      place
    );

    const trustFile = yield* authority.certificate.pipe(
      Effect.flatMap((certificate) => writeTrustFile(root, certificate)),
      Effect.when(
        Effect.succeed(access.network && !Record.isEmptyRecord(config.mask))
      )
    );

    const host = yield* hostVariables([
      ...keptHostVariables,
      ...config.passEnv,
    ]).pipe(
      Effect.flatMap((variables) => Effect.fromResult(masks.hide(variables)))
    );

    const unreadable = Arr.dedupe([
      ...config.denyFiles,
      ...(yield* pipe(config.denyFiles, Effect.forEach(canonicalPath))),
    ]);

    const own = [workspace, home, temp];

    yield* refuseDenied(unreadable, own);

    const added = yield* addedWriteFolders(config.allowWrite, own);

    const listed = added.map(({ resolved }) => resolved);

    const writable = [
      ...(access.writeWorkspace ? [workspace] : []),
      home,
      temp,
    ];

    const linkFree = Arr.dedupe([
      ...listed,
      ...added.map(({ written }) => written),
      ...Option.toArray(config.dir),
    ]);

    const hostRoots = [
      ...(Option.isSome(config.dir) ? [workspace] : []),
      ...listed,
    ];

    const deniedPaths = config.denyWrite.filter(
      (entry) => !isRelativePattern(entry)
    );

    const writeDenied = {
      except: [home, temp],
      paths: Arr.dedupe([
        ...deniedPaths,
        ...(yield* pipe(deniedPaths, Effect.forEach(canonicalPath))),
      ]),
      patterns: config.denyWrite.filter(isRelativePattern),
      roots: hostRoots,
    };

    const rules = {
      allowWrite: listed,
      keychain: config.keychain,
      pinned: own,
      sockets: Option.isSome(config.dir) ? [home, temp] : writable,
      writeDenied,
      linkFree,
      network,
      unreadable,
      writable,
    } satisfies ProfileInput;

    yield* platform.prepare(rules);

    const fileRules = {
      folders: own,
      pinned: own,
      linkFree,
      unreadable,
      writeDenied,
    };

    const file = {
      read: fileCommandRunner(
        platform.fileCommand({ ...fileRules, readOnly: true }),
        temp
      ),
      write: fileCommandRunner(platform.fileCommand(fileRules), temp),
    } satisfies FileCommands;

    const paths = yield* makeWorkspacePaths(
      access.workspaceRoot,
      workspace,
      home,
      unreadable
    );

    const commands = yield* Scope.fork(scope, "parallel");

    const watch = yield* makeFolderWatch(commands, paths);

    const runner: CommandRunner = {
      launchOf: platform.command(rules),
      commands,
      config,
      home,
      host,
      masks,
      paths,
      network,
      temp,
      trustFile,
      workspace,
    };

    return {
      close: Scope.close(scope, Exit.void),
      fileTools: platform.fileTools,
      start: (command: string, settings: CommandSettings) =>
        startCommand(runner, command, settings),
      watch,
      bridgePorts,
      file,
      network,
      paths,
      record,
      root,
      workspace,
    };
  }).pipe(
    Scope.provide(scope),
    Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause)))
  );
});

export type Sandbox = Effect.Success<ReturnType<typeof makeSandbox>>;

const expanded = Effect.fnUntraced(function* expandConfig(
  config: SandboxConfig
) {
  const directories = yield* UserDirectories.UserDirectories;

  return expandHome(config, yield* directories.home);
});

export const resumeSandbox = Effect.fnUntraced(function* resume(
  options: SandboxConfig,
  base: BaseFolder,
  proxy: SharedProxy["Service"],
  id: string
) {
  const record = yield* resumableRecord(yield* expanded(options), base, id);

  if (Option.isNone(record)) {
    return Option.none<Sandbox>();
  }

  return Option.some(
    yield* makeSandbox(options, proxy, {
      _tag: "Existing",
      record: record.value,
    })
  );
});

export const isResumable = Effect.fnUntraced(function* recordStillOpens(
  options: SandboxConfig,
  base: BaseFolder,
  id: string
) {
  return Option.isSome(
    yield* resumableRecord(yield* expanded(options), base, id)
  );
});

export const removeSandbox = Effect.fnUntraced(function* remove(
  options: SandboxConfig,
  base: BaseFolder,
  known: Option.Option<SandboxRecord>,
  id: string
) {
  const config = yield* expanded(options);

  yield* removeRecorded(config, base, known, id);
});
