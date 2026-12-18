import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Stream from "effect/Stream";

import { collectText, exitCodeOf } from "./exitStatus.ts";
import { Platform, startRetries } from "./platform.ts";
import type { Launch, LaunchOf } from "./platform.ts";

export const shell = (script: string, args: readonly string[]) => [
  "/bin/sh",
  "-c",
  script,
  "sh",
  ...args,
];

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
    stdin: input === undefined ? "ignore" : Stream.make(input),
  });

  yield* groupOf(child);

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
        stderr: collectText(handle.stderr),
        stdout: Stream.mkUint8Array(handle.stdout),
      },
      { concurrency: "unbounded" }
    );
  }, Effect.scoped);

export type FileCommand = ReturnType<typeof fileCommandRunner>;
