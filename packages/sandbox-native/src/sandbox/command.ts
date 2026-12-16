import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import type { ChildProcessHandle } from "effect/process/ChildProcessSpawner";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { concatBytes } from "../net/stream.ts";
import { commandEnvironment } from "./environment.ts";
import { collectText, exitCodeOf } from "./exitStatus.ts";
import type { SandboxConfig } from "./options.ts";
import { Platform, startRetries } from "./platform.ts";
import type { LaunchOf } from "./platform.ts";
import type { Network } from "./rules.ts";
import type { makeWorkspacePaths } from "./workspace.ts";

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
  readonly home: string;
  readonly host: Readonly<Record<string, string>>;
  readonly launchOf: LaunchOf<string>;
  readonly paths: Effect.Success<ReturnType<typeof makeWorkspacePaths>>;
  readonly network: Network;
  readonly temp: string;
  readonly workspace: string;
}

const killerOf = Effect.fnUntraced(function* killerOfGroup(
  handle: ChildProcessHandle
) {
  const { groupOf } = yield* Platform;
  const group = yield* groupOf(handle);

  if (Option.isNone(group)) {
    return (signal?: ChildProcess.Signal) =>
      Effect.ignore(handle.kill({ killSignal: signal }));
  }

  const kill = (signal: ChildProcess.Signal = "SIGTERM") =>
    Effect.ignore(
      Effect.when(
        Effect.try(() => process.kill(-group.value, signal)),
        handle.isRunning
      )
    );

  yield* Effect.addFinalizer(() =>
    Effect.all(
      (["SIGTERM", "SIGKILL"] as const).map((signal) =>
        kill(signal).pipe(
          Effect.andThen(Effect.exit(handle.exitStatus)),
          Effect.timeoutOption(sigtermToSigkillGrace)
        )
      )
    )
  );

  return kill;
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
    denyEnv: config.denyEnv,
    given: { ...settings.given, ...settings.env },
    homeDirectory: runner.home,
    host: runner.host,
    passEnv: config.passEnv,
    network: runner.network,
    tempDirectory: runner.temp,
  });

  const launch = Effect.gen(function* launchOnce() {
    const commandScope = yield* Scope.fork(commands, "sequential");
    const cleaned = yield* Deferred.make<boolean>();

    yield* Scope.addFinalizer(commandScope, Deferred.succeed(cleaned, true));

    const launched = Effect.gen(function* launchInScope() {
      const {
        argv: [program, ...args],
        options,
      } = yield* runner.launchOf(command, { cwd, env });

      const child = yield* ChildProcess.make(program, args, {
        ...options,
        detached: true,
        extendEnv: false,
        forceKillAfter: sigtermToSigkillGrace,
        stdin: settings.stdin,
      });

      return { handle: child, kill: yield* killerOf(child) };
    });

    return {
      ...(yield* launched.pipe(
        Scope.provide(commandScope),
        Effect.onExit((exit) =>
          Exit.isFailure(exit) ? Scope.close(commandScope, exit) : Effect.void
        )
      )),
      ended: Deferred.await(cleaned),
      stop: Scope.close(commandScope, Exit.void).pipe(
        Effect.andThen(Deferred.await(cleaned))
      ),
    };
  });

  const { ended, handle, kill, stop } = yield* Effect.retry(launch, {
    times: startRetries,
    while: canStartAgain,
  });

  yield* handle.exitStatus.pipe(
    Effect.exit,
    Effect.ensuring(stop),
    Effect.forkIn(commands)
  );

  return { ended, handle, kill, stop };
});

export const shell = (script: string, args: readonly string[]) => [
  "/bin/sh",
  "-c",
  script,
  "sh",
  ...args,
];

export const fileCommandRunner =
  (launchOf: LaunchOf<readonly string[]>, cwd: string) =>
  (command: readonly string[], input?: Uint8Array) =>
    Effect.scoped(
      Effect.gen(function* runFileCommand() {
        const { canStartAgain, groupOf } = yield* Platform;

        const start = Effect.gen(function* startFileCommand() {
          const {
            argv: [program, ...args],
            options,
          } = yield* launchOf(command, {
            env: { PATH: "/usr/bin:/bin" },
            cwd,
          });

          const child = yield* ChildProcess.make(program, args, {
            ...options,
            extendEnv: false,
            stdin: input === undefined ? "ignore" : Stream.make(input),
          });

          yield* groupOf(child);

          return child;
        });

        const handle = yield* Effect.retry(start, {
          times: startRetries,
          while: canStartAgain,
        });

        return yield* Effect.all(
          {
            exitCode: handle.exitStatus.pipe(Effect.map(exitCodeOf)),
            stderr: collectText(handle.stderr),
            stdout: Stream.runCollect(handle.stdout).pipe(
              Effect.map(concatBytes)
            ),
          },
          { concurrency: "unbounded" }
        );
      })
    );

export type FileCommand = ReturnType<typeof fileCommandRunner>;
