import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Stream from "effect/Stream";

import { sandboxExec } from "../availability.ts";
import { concatBytes } from "../stream.ts";
import { collectText, exitCodeOf } from "./exit-status.ts";

export const shell = (script: string, args: readonly string[]) => [
  "/bin/sh",
  "-c",
  script,
  "sh",
  ...args,
];

export const fileCommandRunner =
  (profile: string, cwd: string) =>
  (command: readonly string[], input?: Uint8Array) =>
    Effect.scoped(
      Effect.gen(function* runFileCommand() {
        const handle = yield* ChildProcess.make(
          sandboxExec,
          ["-p", profile, ...command],
          {
            env: { PATH: "/usr/bin:/bin" },
            extendEnv: false,
            stdin: input === undefined ? "ignore" : Stream.make(input),
            cwd,
          }
        );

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
