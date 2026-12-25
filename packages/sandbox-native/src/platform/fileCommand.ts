import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Stream from "effect/Stream";

import { collectText, exitCodeOf } from "./exitStatus.ts";
import { limitOutput } from "./outputLimit.ts";
import { Platform, startRetries } from "./platform.ts";
import type { Launch, LaunchOf } from "./platform.ts";

export const shell = (script: string, args: readonly string[]) => [
  "/bin/sh",
  "-c",
  script,
  "sh",
  ...args,
];

export const isMoreThanChange =
  'printf "%s" "$failed" | grep -qv -e "No such file or directory$" -e "Not a directory$" -e "Directory not empty$"';

const endGrace = "10 seconds";

const startFileCommand = Effect.fnUntraced(function* startInScope(
  launched: ReturnType<LaunchOf<readonly string[]>>,
  input: Uint8Array | undefined
) {
  const { groupOf } = yield* Platform;

  const prepared: Launch = yield* launched;
  const [program, ...args] = prepared.argv;

  const child = yield* ChildProcess.make(program, args, {
    ...prepared.options,
    extendEnv: false,
    killSignal: "SIGKILL",
    stdin: input === undefined ? "ignore" : Stream.make(input),
  });

  const group = yield* groupOf(child);

  if (Option.isSome(group)) {
    const stop = Effect.ignore(child.kill({ killSignal: "SIGKILL" })).pipe(
      Effect.andThen(Effect.timeoutOption(group.value.ended, endGrace))
    );

    yield* Effect.addFinalizer((exit) =>
      Exit.isFailure(exit) ? stop : Effect.void
    );
  }

  return child;
});

export const fileCommandRunner = (
  launchOf: LaunchOf<readonly string[]>,
  cwd: string
) =>
  Effect.fnUntraced(function* runFileCommand(
    command: readonly string[],
    input?: Uint8Array
  ) {
    const { canStartAgain } = yield* Platform;

    const launched = launchOf(command, {
      env: { PATH: "/usr/bin:/bin" },
      cwd,
    });

    const handle = yield* Effect.retry(startFileCommand(launched, input), {
      times: startRetries,
      while: canStartAgain,
    });

    return yield* Effect.all(
      {
        exitCode: handle.exitStatus.pipe(Effect.map(exitCodeOf)),
        stderr: collectText(limitOutput(handle.stderr)),
        stdout: Stream.mkUint8Array(limitOutput(handle.stdout)),
      },
      { concurrency: "unbounded" }
    );
  }, Effect.scoped);

export type FileCommand = ReturnType<typeof fileCommandRunner>;
