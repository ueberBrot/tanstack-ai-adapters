import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import type { ChildProcessHandle } from "effect/process/ChildProcessSpawner";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { concatBytes } from "../net/stream.ts";
import { commandEnvironment } from "./environment.ts";
import { collectText, exitCodeOf } from "./exitStatus.ts";
import type { SandboxConfig } from "./options.ts";
import { Platform } from "./platform.ts";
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
    kill().pipe(
      Effect.andThen(Effect.exit(handle.exitStatus)),
      Effect.timeoutOption(sigtermToSigkillGrace)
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

  const cwd =
    settings.cwd === undefined
      ? runner.workspace
      : yield* runner.paths.follow(settings.cwd);

  const commandScope = yield* Scope.fork(commands, "sequential");

  const closeOnFailure = Effect.onError((cause: Cause.Cause<unknown>) =>
    Scope.close(commandScope, Exit.failCause(cause))
  );

  const env = commandEnvironment({
    denyEnv: config.denyEnv,
    given: { ...settings.given, ...settings.env },
    homeDirectory: runner.home,
    host: runner.host,
    passEnv: config.passEnv,
    network: runner.network,
    tempDirectory: runner.temp,
  });

  const { handle, kill } = yield* Effect.gen(function* launch() {
    const {
      argv: [program, ...args],
      options,
    } = yield* runner.launchOf(command, { cwd, env });

    const launched = yield* ChildProcess.make(program, args, {
      ...options,
      detached: true,
      extendEnv: false,
      forceKillAfter: sigtermToSigkillGrace,
      stdin: settings.stdin,
    });

    return {
      handle: launched,
      kill: yield* killerOf(launched),
    };
  }).pipe(Scope.provide(commandScope), closeOnFailure);

  const stop = Scope.close(commandScope, Exit.void);

  const ending = yield* handle.exitStatus.pipe(
    Effect.exit,
    Effect.andThen(stop),
    Effect.forkIn(commands)
  );

  return { ended: Fiber.await(ending), handle, kill, stop };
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
        const {
          argv: [program, ...args],
          options,
        } = yield* launchOf(command, {
          env: { PATH: "/usr/bin:/bin" },
          cwd,
        });

        const handle = yield* ChildProcess.make(program, args, {
          ...options,
          extendEnv: false,
          stdin: input === undefined ? "ignore" : Stream.make(input),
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
