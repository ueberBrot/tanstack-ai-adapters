import * as Arr from "effect/Array";
import type * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import type * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as UserDirectories from "effect/persistence/UserDirectories";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Scope from "effect/Scope";

import type { SharedProxy } from "../net/sharedProxy.ts";
import { BaseFolderMoved } from "./baseFolder.ts";
import type { BaseFolder } from "./baseFolder.ts";
import { outsideRemovedDir } from "./baseInDir.ts";
import { commandEnvironment, keptHostVariables } from "./environment.ts";
import { fileCommandRunner, shell } from "./fileCommand.ts";
import {
  folderIdentity,
  foldersOf,
  makeRoot,
  removeFolders,
} from "./folders.ts";
import type { SandboxAccess } from "./folders.ts";
import { expandHome } from "./options.ts";
import type { SeatbeltConfig } from "./options.ts";
import { Platform } from "./platform.ts";
import type { ArgvOf } from "./platform.ts";
import { removeRecorded, resumableRecord } from "./record.ts";
import type { SandboxRecord } from "./record.ts";
import { isRelativePattern } from "./rules.ts";
import type { Network } from "./rules.ts";
import { makeFolderWatch } from "./watch.ts";
import {
  addedWriteFolders,
  canonicalPath,
  isWithin,
  makeWorkspacePaths,
} from "./workspace.ts";

const sigtermToSigkillGrace = "1 second";

class FolderSetupFailed extends Data.TaggedError("FolderSetupFailed")<{
  readonly provider: string;
  readonly root: string;
  readonly stderr: string;
}> {
  override get message() {
    return `${this.provider}: cannot set up the folders of ${JSON.stringify(this.root)}: ${this.stderr.trim()}`;
  }
}

interface CommandSettings {
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly given: Readonly<Record<string, string>>;
  readonly stdin: ChildProcess.CommandInput;
}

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
      pinned: [],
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
    names.map((name) =>
      Config.option(Config.String(name)).pipe(
        Effect.map(Option.map((value) => [name, value] as const))
      )
    )
  ).pipe(Effect.map((entries) => Object.fromEntries(Arr.getSomes(entries))));

const preparedConfig = Effect.fnUntraced(function* prepareConfig(
  config: SeatbeltConfig
) {
  const directories = yield* UserDirectories.UserDirectories;
  const platform = yield* Platform;

  yield* platform.check;

  return expandHome(config, yield* directories.home);
});

interface CommandRunner {
  readonly argvOf: ArgvOf<string>;
  readonly commands: Scope.Closeable;
  readonly config: SeatbeltConfig;
  readonly home: string;
  readonly host: Readonly<Record<string, string>>;
  readonly paths: Effect.Success<ReturnType<typeof makeWorkspacePaths>>;
  readonly network: Network;
  readonly temp: string;
  readonly workspace: string;
}

const startCommand = Effect.fnUntraced(function* startCommandInItsGroup(
  runner: CommandRunner,
  command: string,
  settings: CommandSettings
) {
  const { commands, config } = runner;

  const cwd =
    settings.cwd === undefined
      ? runner.workspace
      : yield* runner.paths.follow(settings.cwd);

  const commandScope = yield* Scope.fork(commands, "sequential");

  const closeOnFailure = Effect.onError((cause: Cause.Cause<unknown>) =>
    Scope.close(commandScope, Exit.failCause(cause))
  );

  const handle = yield* runner.argvOf(command, cwd).pipe(
    Effect.flatMap(([program, ...args]) =>
      ChildProcess.make(program, args, {
        cwd,
        detached: true,
        env: commandEnvironment({
          denyEnv: config.denyEnv,
          given: { ...settings.given, ...settings.env },
          homeDirectory: runner.home,
          host: runner.host,
          passEnv: config.passEnv,
          network: runner.network,
          tempDirectory: runner.temp,
        }),
        extendEnv: false,
        forceKillAfter: sigtermToSigkillGrace,
        stdin: settings.stdin,
      })
    ),
    Scope.provide(commandScope),
    closeOnFailure
  );

  const stopProcessGroup = Scope.close(commandScope, Exit.void);

  yield* handle.exitStatus.pipe(
    Effect.exit,
    Effect.andThen(stopProcessGroup),
    Effect.forkIn(commands)
  );

  return { handle, stop: stopProcessGroup };
});

const offline = { _tag: "Offline" } satisfies Network;

const proxyNetwork = (
  address: NetAddress.SocketAddress,
  localBinding: boolean
) =>
  (address._tag === "UnixPathAddress"
    ? offline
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
  Exit.isFailure(exit) ? Effect.ignore(removeFolders([root])) : Effect.void;

const newRoot = Effect.fnUntraced(function* makeRootInBase(
  config: SeatbeltConfig,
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
  config: SeatbeltConfig,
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
  options: SeatbeltConfig,
  proxy: SharedProxy["Service"],
  place: Place
) {
  const scope = yield* Scope.make("sequential");

  const bridgePorts = new Set<number>();

  return yield* Effect.gen(function* attachThenBuild() {
    const platform = yield* Platform;

    const access = place._tag === "New" ? place.access : place.record;

    const network = access.network
      ? yield* proxy
          .attach(
            { ...options.policy, bridgePorts: () => [...bridgePorts] },
            { _tag: "Tcp" }
          )
          .pipe(
            Effect.map((channel) =>
              proxyNetwork(channel.address, options.localBinding)
            )
          )
      : offline;

    const config = yield* preparedConfig(options);

    const { home, record, root, temp, workspace } = yield* placeFolders(
      config,
      access,
      place
    );

    const host = yield* hostVariables([
      ...keptHostVariables,
      ...config.passEnv,
    ]);

    const unreadable = [
      ...new Set([
        ...config.denyFiles,
        ...(yield* Effect.all(config.denyFiles.map(canonicalPath))),
      ]),
    ];

    const own = [workspace, home, temp];

    const added = yield* addedWriteFolders(config.allowWrite, own);

    const listed = added.map(({ resolved }) => resolved);

    const writable = [
      ...(access.writeWorkspace ? [workspace] : []),
      home,
      temp,
    ];

    const linkFree = [
      ...new Set([
        ...listed,
        ...added.map(({ written }) => written),
        ...Option.toArray(config.dir),
      ]),
    ];

    const hostRoots = [
      ...(Option.isSome(config.dir) ? [workspace] : []),
      ...listed,
    ];

    const deniedPaths = config.denyWrite.filter(
      (entry) => !isRelativePattern(entry)
    );

    const writeDenied = {
      except: [home, temp],
      paths: [
        ...new Set([
          ...deniedPaths,
          ...(yield* Effect.all(deniedPaths.map(canonicalPath))),
        ]),
      ],
      patterns: config.denyWrite.filter(isRelativePattern),
      roots: hostRoots,
    };

    const argvOf = platform.command({
      allowWrite: listed,
      keychain: config.keychain,
      pinned: own,
      sockets: Option.isSome(config.dir) ? [home, temp] : writable,
      writeDenied,
      linkFree,
      network,
      unreadable,
      writable,
    });

    const file = fileCommandRunner(
      platform.fileCommand({
        folders: own,
        pinned: own,
        linkFree,
        unreadable,
        writeDenied,
      }),
      temp
    );

    const paths = yield* makeWorkspacePaths(
      access.workspaceRoot,
      workspace,
      home,
      unreadable
    );

    const commands = yield* Scope.fork(scope, "parallel");

    const watch = yield* makeFolderWatch(commands, paths);

    const runner: CommandRunner = {
      argvOf,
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
  config: SeatbeltConfig
) {
  const directories = yield* UserDirectories.UserDirectories;

  return expandHome(config, yield* directories.home);
});

export const resumeSandbox = Effect.fnUntraced(function* resume(
  options: SeatbeltConfig,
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
  options: SeatbeltConfig,
  base: BaseFolder,
  id: string
) {
  return Option.isSome(
    yield* resumableRecord(yield* expanded(options), base, id)
  );
});

export const removeSandbox = Effect.fnUntraced(function* remove(
  options: SeatbeltConfig,
  base: BaseFolder,
  known: Option.Option<SandboxRecord>,
  id: string
) {
  const config = yield* expanded(options);

  yield* removeRecorded(config, base, known, id);
});
