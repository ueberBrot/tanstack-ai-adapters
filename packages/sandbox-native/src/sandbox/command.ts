import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import type { ChildProcessHandle } from "effect/process/ChildProcessSpawner";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { sigkill, sigterm } from "../platform/exitStatus.ts";
import type { Network } from "../platform/network.ts";
import type { SandboxConfig } from "../platform/options.ts";
import { Platform, startRetries } from "../platform/platform.ts";
import type { Launch, LaunchOf } from "../platform/platform.ts";
import type { WorkspacePaths } from "../workspace/workspacePaths.ts";
import { commandEnvironment } from "./environment.ts";

const sigtermToSigkillGrace = "1 second";

export interface CommandSettings {
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly given: Readonly<Record<string, string>>;
  readonly stdin: ChildProcess.CommandInput;
}

export interface CommandRunner {
  readonly commands: Scope.Closeable;
  readonly config: SandboxConfig;
  readonly defaults: Readonly<Record<string, string>>;
  readonly home: string;
  readonly host: Readonly<Record<string, string>>;
  readonly launchOf: LaunchOf<string>;
  readonly paths: WorkspacePaths;
  readonly network: Network;
  readonly temp: string;
  readonly workspace: string;
}

const killerOf = Effect.fnUntraced(function* killerOfGroup(
  handle: ChildProcessHandle
) {
  const { groupOf } = yield* Platform;
  const inner = yield* groupOf(handle);
  const leader: number = handle.pid;
  const group = Option.getOrElse(inner, () => leader);

  const kill = (signal: number) =>
    Effect.ignore(
      Effect.when(
        Effect.try(() => process.kill(-group, signal)),
        handle.isRunning
      )
    );

  if (Option.isSome(inner)) {
    yield* Effect.addFinalizer(() =>
      Effect.forEach(
        [sigterm, sigkill],
        (signal) =>
          kill(signal).pipe(
            Effect.andThen(Effect.exit(handle.exitStatus)),
            Effect.timeoutOption(sigtermToSigkillGrace)
          ),
        { discard: true }
      )
    );
  }

  return kill;
});

const untilRead = Effect.fnUntraced(function* tellWhenRead<A, E>(
  output: Stream.Stream<A, E>
) {
  const read = yield* Deferred.make<boolean>();

  return {
    output: Stream.ensuring(output, Deferred.succeed(read, true)),
    read: Deferred.await(read),
  };
});

export const startCommand = Effect.fnUntraced(function* startCommandInItsGroup(
  runner: CommandRunner,
  command: string,
  settings: CommandSettings
) {
  const { commands, config } = runner;
  const { canStartAgain } = yield* Platform;

  const cwd =
    settings.cwd === undefined
      ? runner.workspace
      : yield* runner.paths.follow(settings.cwd);

  const env = commandEnvironment({
    defaults: runner.defaults,
    denyEnv: config.denyEnv,
    given: { ...settings.given, ...settings.env },
    homeDirectory: runner.home,
    host: runner.host,
    passEnv: config.passEnv,
    network: runner.network,
    tempDirectory: runner.temp,
  });

  const launch = Effect.gen(function* launchOnce() {
    const outputScope = yield* Scope.fork(commands, "sequential");
    const commandScope = yield* Scope.fork(outputScope, "sequential");
    const cleaned = yield* Deferred.make<boolean>();

    const stop = Scope.close(commandScope, Exit.void).pipe(
      Effect.andThen(Deferred.await(cleaned))
    );

    yield* Scope.addFinalizer(commandScope, Deferred.succeed(cleaned, true));

    const launched = Effect.gen(function* launchInScope() {
      const prepared: Launch = yield* runner.launchOf(command, { cwd, env });
      const [program, ...args] = prepared.argv;

      const child = yield* ChildProcess.make(program, args, {
        ...prepared.options,
        detached: true,
        extendEnv: false,
        forceKillAfter: sigtermToSigkillGrace,
        stdin: settings.stdin,
      }).pipe(Scope.provide(outputScope));

      yield* Scope.addFinalizer(outputScope, stop);

      const terminate = Effect.ignore(
        child.kill({
          forceKillAfter: sigtermToSigkillGrace,
          killSignal: "SIGTERM",
        })
      );

      yield* Scope.addFinalizer(commandScope, terminate);

      return { handle: child, kill: yield* killerOf(child) };
    });

    return {
      ...(yield* launched.pipe(
        Scope.provide(commandScope),
        Effect.onExitIf(Exit.isFailure, (exit) =>
          Scope.close(outputScope, exit)
        )
      )),
      close: Scope.close(outputScope, Exit.void),
      ended: Deferred.await(cleaned),
      stop,
    };
  });

  const { close, ended, handle, kill, stop } = yield* Effect.retry(launch, {
    times: startRetries,
    while: canStartAgain,
  });

  const stderr = yield* untilRead(handle.stderr);
  const stdout = yield* untilRead(handle.stdout);

  yield* handle.exitStatus.pipe(
    Effect.exit,
    Effect.ensuring(stop),
    Effect.andThen(Effect.all([stderr.read, stdout.read])),
    Effect.ensuring(close),
    Effect.forkIn(commands)
  );

  return {
    stderr: stderr.output,
    stdout: stdout.output,
    ended,
    handle,
    kill,
    stop,
  };
});
