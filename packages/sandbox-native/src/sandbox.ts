import * as Arr from "effect/Array";
import type * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import type * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as UserDirectories from "effect/persistence/UserDirectories";
import * as ChildProcess from "effect/process/ChildProcess";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { missingSandboxExec, sandboxExec } from "./availability.ts";
import { bridgePorts, claimBridges } from "./bridges.ts";
import type { BridgeOwner } from "./bridges.ts";
import { commandEnvironment, keptHostVariables } from "./environment.ts";
import { expandHome } from "./options.ts";
import type { SeatbeltConfig } from "./options.ts";
import { seatbeltProfile } from "./profile.ts";
import type { Network } from "./profile.ts";
import type { SharedProxy } from "./proxy.ts";
import { canonicalPath, makeWorkspacePaths } from "./workspace.ts";

const sigtermToSigkillGrace = "1 second";

const signalNumbersSharedByMacosAndLinux = {
  SIGABRT: 6,
  SIGALRM: 14,
  SIGFPE: 8,
  SIGHUP: 1,
  SIGILL: 4,
  SIGINT: 2,
  SIGKILL: 9,
  SIGPIPE: 13,
  SIGQUIT: 3,
  SIGSEGV: 11,
  SIGTERM: 15,
  SIGTRAP: 5,
} as const satisfies Partial<Record<ChildProcess.Signal, number>>;

type NumberedSignal = keyof typeof signalNumbersSharedByMacosAndLinux;

const isNumberedSignal = (signal: string): signal is NumberedSignal =>
  Object.hasOwn(signalNumbersSharedByMacosAndLinux, signal);

/**
 * Finds the name of a signal number that macOS and Linux share.
 *
 * @param number - A signal number.
 * @returns The name, or `undefined`.
 */
export const signalWithNumber = (number: number) =>
  Object.keys(signalNumbersSharedByMacosAndLinux)
    .filter(isNumberedSignal)
    .find((signal) => signalNumbersSharedByMacosAndLinux[signal] === number);

/**
 * Gives the exit code of a command, or 128 plus the signal number for a
 * command that a signal ended, as a shell does.
 *
 * @param status - How the command ended.
 * @returns The exit code.
 */
export const exitCodeOf = (status: ChildProcessSpawner.ExitStatus) => {
  if (status._tag === "Exited") {
    return Number(status.code);
  }

  return (
    128 +
    (isNumberedSignal(status.signal)
      ? signalNumbersSharedByMacosAndLinux[status.signal]
      : 0)
  );
};

/**
 * Collects command output as UTF-8 text.
 *
 * @param stream - The output.
 * @returns The text.
 */
export const collectText = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  Stream.mkString(Stream.decodeText(stream));

interface CommandSettings {
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly given: Readonly<Record<string, string>>;
  readonly stdin: ChildProcess.CommandInput;
}

interface SandboxFolders {
  readonly home: string;
  readonly root: string;
  readonly temp: string;
  readonly workspace: string;
}

const foldersToRemove = (
  { dir, removeOnDestroy }: SeatbeltConfig,
  { home, root, temp, workspace }: SandboxFolders
) => {
  if (Option.isNone(dir)) {
    return removeOnDestroy ? [root] : [temp, home];
  }

  return removeOnDestroy ? [root, workspace] : [root];
};

const sandboxFolders = (config: SeatbeltConfig) =>
  Effect.gen(function* folders() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directories = yield* UserDirectories.UserDirectories;
    const baseDir = Option.getOrUndefined(config.baseDir);

    if (baseDir !== undefined) {
      yield* fs.makeDirectory(baseDir, { recursive: true });
    }

    const root = yield* fs.realPath(
      yield* fs.makeTempDirectory({
        directory: baseDir,
        prefix: "tanstack-seatbelt-",
      })
    );

    const temp = path.join(root, "tmp");
    const home = path.join(root, "home");

    const workspace = Option.getOrElse(config.dir, () =>
      path.join(root, "workspace")
    );

    const leftovers = foldersToRemove(config, { home, root, temp, workspace });

    yield* Effect.addFinalizer(() =>
      Effect.all(
        leftovers.map((folder) =>
          fs.remove(folder, { force: true, recursive: true })
        ),
        { discard: true }
      ).pipe(Effect.ignore)
    );

    yield* fs.makeDirectory(temp);

    yield* fs.makeDirectory(path.join(home, "Library"), { recursive: true });

    yield* fs.symlink(
      path.join(yield* directories.home, "Library", "Keychains"),
      path.join(home, "Library", "Keychains")
    );

    yield* fs.makeDirectory(workspace, { recursive: true });

    return { home, temp, workspace: yield* fs.realPath(workspace) };
  });

const hostVariables = (names: readonly string[]) =>
  Effect.all(
    names.map((name) =>
      Config.option(Config.String(name)).pipe(
        Effect.map(Option.map((value) => [name, value] as const))
      )
    )
  ).pipe(Effect.map((entries) => Object.fromEntries(Arr.getSomes(entries))));

const preparedConfig = (config: SeatbeltConfig) =>
  Effect.gen(function* prepare() {
    const fs = yield* FileSystem.FileSystem;
    const directories = yield* UserDirectories.UserDirectories;

    yield* fs
      .access(sandboxExec, { ok: true })
      .pipe(Effect.mapError(missingSandboxExec));

    return expandHome(config, yield* directories.home);
  });

interface CommandRunner {
  readonly commands: Scope.Closeable;
  readonly config: SeatbeltConfig;
  readonly home: string;
  readonly host: Readonly<Record<string, string>>;
  readonly owner: BridgeOwner;
  readonly paths: Effect.Success<ReturnType<typeof makeWorkspacePaths>>;
  readonly profile: (bridges: readonly number[]) => string;
  readonly network: Network;
  readonly temp: string;
  readonly workspace: string;
}

const startCommand = (
  runner: CommandRunner,
  command: string,
  settings: CommandSettings
) =>
  Effect.gen(function* startCommandInItsGroup() {
    const { commands, config } = runner;

    const cwd =
      settings.cwd === undefined
        ? runner.workspace
        : yield* runner.paths.follow(settings.cwd);

    claimBridges(runner.owner, command);

    const commandScope = yield* Scope.fork(commands, "sequential");

    const closeOnFailure = Effect.onError((cause: Cause.Cause<unknown>) =>
      Scope.close(commandScope, Exit.failCause(cause))
    );

    const handle = yield* ChildProcess.make(
      sandboxExec,
      [
        "-p",
        runner.profile(bridgePorts(runner.owner)),
        "/bin/sh",
        "-c",
        command,
      ],
      {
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
      }
    ).pipe(Scope.provide(commandScope), closeOnFailure);

    const stopProcessGroup = Scope.close(commandScope, Exit.void);

    yield* handle.exitStatus.pipe(
      Effect.exit,
      Effect.andThen(stopProcessGroup),
      Effect.forkIn(commands)
    );

    return { handle, stop: stopProcessGroup };
  });

const watchFolder = (
  commands: Scope.Scope,
  folder: string,
  onChange: (event: FileSystem.WatchEvent) => void
) =>
  Effect.gen(function* startWatching() {
    const fs = yield* FileSystem.FileSystem;
    const ready = yield* Deferred.make<boolean>();

    const watching = yield* fs
      .watch(folder, {
        onReady: () => {
          Deferred.doneUnsafe(ready, Effect.succeed(true));
        },
        recursive: true,
      })
      .pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            onChange(event);
          })
        ),
        Effect.forkIn(commands)
      );

    yield* Deferred.await(ready).pipe(Effect.raceFirst(Fiber.join(watching)));

    return { stop: Fiber.interrupt(watching) };
  });

/** What the caller's `SandboxPolicy` grants a sandbox. */
export interface SandboxAccess {
  readonly network: boolean;
  readonly writeWorkspace: boolean;
  readonly workspaceRoot: string;
}

const offline = { _tag: "Offline" } satisfies Network;

const proxyNetwork = (address: NetAddress.SocketAddress) =>
  (address._tag === "UnixPathAddress"
    ? offline
    : { _tag: "Proxy", port: address.port }) satisfies Network;

/**
 * Attaches to the shared proxy first when the policy grants network, so the
 * sandbox counts as a proxy user from the start of `create()`, then builds
 * the sandbox in a scope that `destroy` closes. Without network the sandbox
 * gets no channel and its profile allows no connection.
 *
 * @param options - The validated provider options.
 * @param proxy - The shared proxy.
 * @param access - What the caller's `SandboxPolicy` grants.
 * @returns The sandbox.
 */
export const makeSandbox = (
  options: SeatbeltConfig,
  proxy: SharedProxy,
  access: SandboxAccess
) =>
  Effect.gen(function* createSandbox() {
    const scope = yield* Scope.make("sequential");

    const owner: BridgeOwner = { _tag: "BridgeOwner" };

    return yield* Effect.gen(function* attachThenBuild() {
      const network = access.network
        ? yield* proxy
            .attach(
              { ...options.policy, bridgePorts: () => bridgePorts(owner) },
              { _tag: "Tcp" }
            )
            .pipe(Effect.map((channel) => proxyNetwork(channel.address)))
        : offline;

      const config = yield* preparedConfig(options);

      const { home, temp, workspace } = yield* sandboxFolders(config);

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

      const writable = [
        ...(access.writeWorkspace ? [workspace] : []),
        home,
        temp,
        ...(yield* Effect.all(config.allowWrite.map(canonicalPath))),
      ];

      const profile = (bridges: readonly number[]) =>
        seatbeltProfile({
          bridgePorts: bridges,
          network,
          unreadable,
          writable,
        });

      const paths = yield* makeWorkspacePaths(
        access.workspaceRoot,
        workspace,
        home,
        unreadable
      );

      const commands = yield* Scope.fork(scope, "parallel");

      const runner: CommandRunner = {
        commands,
        config,
        home,
        host,
        paths,
        network,
        owner,
        profile,
        temp,
        workspace,
      };

      return {
        claimBridges: (handed: string | Uint8Array) => {
          claimBridges(owner, handed);
        },
        destroy: Scope.close(scope, Exit.void),
        start: (command: string, settings: CommandSettings) =>
          startCommand(runner, command, settings),
        watch: (
          folder: string,
          onChange: (event: FileSystem.WatchEvent) => void
        ) => watchFolder(commands, folder, onChange),
        network,
        paths,
        workspace,
      };
    }).pipe(
      Scope.provide(scope),
      Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause)))
    );
  });

/** A sandbox as `makeSandbox` builds it. */
export type Sandbox = Effect.Success<ReturnType<typeof makeSandbox>>;
