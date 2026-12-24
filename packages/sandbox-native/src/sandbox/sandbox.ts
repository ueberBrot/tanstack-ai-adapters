import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as UserDirectories from "effect/persistence/UserDirectories";
import * as Record from "effect/Record";
import * as Scope from "effect/Scope";

import type { Blocked } from "../net/blocked.ts";
import { withModelHosts } from "../net/policy/modelHosts.ts";
import { relayPort } from "../net/reservedPorts.ts";
import { SharedProxy } from "../net/sharedProxy.ts";
import { fileCommandRunner, shell } from "../platform/fileCommand.ts";
import { Networks } from "../platform/network.ts";
import { expandPaths, isRelativePattern } from "../platform/options.ts";
import type { SandboxConfig } from "../platform/options.ts";
import { Platform } from "../platform/platform.ts";
import { networkGrantOf } from "../platform/record.ts";
import type { SandboxRecord } from "../platform/record.ts";
import { RulesRefused } from "../platform/rules.ts";
import type { ProfileInput } from "../platform/rules.ts";
import { BaseFolderMoved } from "../workspace/baseFolder.ts";
import type { BaseFolder } from "../workspace/baseFolder.ts";
import { outsideRemovedDir } from "../workspace/baseInDir.ts";
import type { FileCommands } from "../workspace/files.ts";
import {
  createRoot,
  folderIdentity,
  foldersOf,
  removeFolders,
} from "../workspace/folders.ts";
import type { SandboxAccess } from "../workspace/folders.ts";
import { canonicalPath, pathOnDisk } from "../workspace/links.ts";
import {
  addedWriteFolders,
  deniedPaths,
  isWithin,
  isWithinOnDisk,
  lookupOf,
} from "../workspace/paths.ts";
import {
  pathOfDir,
  removeRecorded,
  resumableRecord,
} from "../workspace/recorded.ts";
import { createFolderWatch } from "../workspace/watch.ts";
import { createWorkspacePaths } from "../workspace/workspacePaths.ts";
import { startCommand } from "./command.ts";
import type { CommandRunner, CommandSettings } from "./command.ts";
import { keptHostVariables } from "./environment.ts";
import { callListeners, callOnBlocked } from "./onBlocked.ts";
import type { BlockedListener } from "./onBlocked.ts";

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
      pinned: [root],
      unreadable: [],
      waypoints: [],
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
    yield* fs.makeDirectory(yield* canonicalPath(workspace), {
      recursive: true,
    });
  }

  return {
    home,
    temp,
    workspace: inRoot ? workspace : yield* pathOnDisk(workspace),
  };
});

const hostVariables = (names: readonly string[]) =>
  Effect.all(
    Record.fromIterableWith(names, (name) => [
      name,
      Config.option(Config.String(name)),
    ])
  ).pipe(Effect.map(Record.getSomes));

const offline = Networks.Offline();

const proxyNetwork = (
  address: NetAddress.SocketAddress,
  localBinding: boolean,
  bridgePorts: () => readonly number[]
) =>
  NetAddress.isUnixPathAddress(address)
    ? Networks.Proxy({
        port: relayPort,
        relay: { socket: address.path, bridgePorts },
        localBinding,
      })
    : Networks.Proxy({ localBinding, port: address.port });

type Place =
  | {
      readonly _tag: "New";
      readonly access: SandboxAccess;
      readonly base: BaseFolder;
    }
  | {
      readonly _tag: "Existing";
      readonly record: SandboxRecord;
    };

const Places = Data.taggedEnum<Place>();

const rollBack = (root: string, exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit)
    ? removeFolders([root]).pipe(
        Effect.andThen(Platform.use(({ record }) => record.remove(root))),
        Effect.ignore
      )
    : Effect.void;

const newRoot = Effect.fnUntraced(function* createRootInBase(
  config: SandboxConfig,
  base: BaseFolder
) {
  const path = yield* Path.Path;
  const pinned = yield* outsideRemovedDir(config, yield* base());

  const root = yield* Effect.acquireRelease(createRoot(pinned), rollBack);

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
  if (Places.$is("Existing")(place)) {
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
    dir: yield* pathOfDir(config),
    mount: Option.isSome(config.dir) ? "Direct" : "Clone",
    networkGrant: access.network ? networkGrantOf(config) : undefined,
    removeOnDestroy: config.removeOnDestroy,
    root,
    rootFolder: yield* identityOf(root),
    workspace: prepared.workspace,
    workspaceFolder: yield* identityOf(prepared.workspace),
  } satisfies SandboxRecord;

  yield* (yield* Platform).record.write(record);

  return { ...prepared, record, root };
});

const openSandbox = Effect.fnUntraced(function* openSandbox(
  options: SandboxConfig,
  place: Place
) {
  const proxy = yield* SharedProxy;
  const scope = yield* Scope.make("sequential");

  const bridgePorts = new Set<number>();
  const openBridgePorts = () => [...bridgePorts];

  const blockedListeners = new Set<BlockedListener>();

  const placed = yield* Deferred.make<string>();

  const onBlocked = (blocked: Blocked) =>
    Deferred.await(placed).pipe(
      Effect.flatMap((id) => callOnBlocked(options.onBlocked, id, blocked))
    );

  return yield* Effect.gen(function* attachThenBuild() {
    const platform = yield* Platform;

    yield* platform.check;

    const config = yield* expandPaths(options);

    const toDir = yield* config.dir.pipe(
      Option.map(lookupOf),
      Effect.transposeOption
    );

    const access = Places.$is("New")(place) ? place.access : place.record;

    const network = access.network
      ? yield* proxy
          .attach(
            {
              allow: withModelHosts(options.policy.allow, access.adapter),
              bridgePorts: openBridgePorts,
              emitBlocked: callListeners(blockedListeners),
              onBlocked,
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

    yield* Deferred.succeed(placed, root);

    const host = yield* hostVariables([
      ...keptHostVariables,
      ...config.passEnv,
    ]);

    const denied = yield* deniedPaths(config.denyFiles);
    const unreadable = denied.paths;

    const unwritable = yield* deniedPaths(
      config.denyWrite.filter((entry) => !isRelativePattern(entry))
    );

    const own = [workspace, home, temp];

    yield* refuseDenied(unreadable, own);

    const { added, nested } = yield* addedWriteFolders(config.allowWrite, own);

    const listed = added.map(({ end }) => end);

    const writable = [
      ...(access.writeWorkspace ? [workspace] : []),
      home,
      temp,
    ];

    const waypoints = [
      ...added,
      ...Option.toArray(toDir),
      denied,
      unwritable,
    ].flatMap((lookup) => lookup.waypoints);

    const writeDenied = {
      except: [home, temp],
      paths: unwritable.paths,
      patterns: config.denyWrite.filter(isRelativePattern),
      roots: [
        ...(Option.isSome(config.dir) ? [workspace] : []),
        ...listed,
        ...nested,
      ],
    };

    const rules = {
      allowWrite: listed,
      keychain: config.keychain,
      pinned: own,
      sockets: Option.isSome(config.dir) ? [home, temp] : writable,
      trustd: config.trustd,
      writeDenied,
      network,
      unreadable,
      waypoints,
      writable,
    } satisfies ProfileInput;

    yield* platform.prepare(rules);

    const fileRules = {
      folders: own,
      pinned: own,
      unreadable,
      waypoints,
      writeDenied,
    };

    const file = {
      read: fileCommandRunner(
        platform.fileCommand({ ...fileRules, readOnly: true }),
        temp
      ),
      write: fileCommandRunner(platform.fileCommand(fileRules), temp),
    } satisfies FileCommands;

    const paths = yield* createWorkspacePaths(
      [...Arr.getSomes([options.dir, config.dir]), access.workspaceRoot],
      workspace,
      home,
      unreadable
    );

    const commands = yield* Scope.fork(scope, "parallel");

    const watch = yield* createFolderWatch(commands, paths);

    const runner: CommandRunner = {
      defaults: platform.variables(rules),
      launchOf: platform.command(rules),
      commands,
      config,
      home,
      host,
      paths,
      network,
      temp,
      workspace,
    };

    return {
      close: Scope.close(scope, Exit.void),
      fileTools: platform.fileTools,
      reportBlocked: options.reportBlocked,
      start: (command: string, settings: CommandSettings) =>
        startCommand(runner, command, settings),
      watch,
      blockedListeners,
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

export type Sandbox = Effect.Success<ReturnType<typeof openSandbox>>;

export const createSandbox = (
  options: SandboxConfig,
  access: SandboxAccess,
  base: BaseFolder
) => openSandbox(options, Places.New({ access, base }));

export const resumeSandbox = Effect.fnUntraced(function* resume(
  options: SandboxConfig,
  base: BaseFolder,
  id: string
) {
  const record = yield* resumableRecord(yield* expandPaths(options), base, id);

  if (Option.isNone(record)) {
    return Option.none<Sandbox>();
  }

  return Option.some(
    yield* openSandbox(options, Places.Existing({ record: record.value }))
  );
});

export const isResumable = Effect.fnUntraced(function* recordStillOpens(
  options: SandboxConfig,
  base: BaseFolder,
  id: string
) {
  return Option.isSome(
    yield* resumableRecord(yield* expandPaths(options), base, id)
  );
});

export const removeSandbox = Effect.fnUntraced(function* remove(
  options: SandboxConfig,
  base: BaseFolder,
  known: Option.Option<SandboxRecord>,
  id: string
) {
  const config = yield* expandPaths(options);

  yield* removeRecorded(config, base, known, id);
});
