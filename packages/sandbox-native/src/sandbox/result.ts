import * as Data from "effect/Data";
import * as Effect from "effect/Effect";

import { collectText, exitCodeOf } from "../platform/exitStatus.ts";
import { limitOutput } from "../platform/outputLimit.ts";
import type { Sandbox } from "./sandbox.ts";

class ExecOutputTooLarge extends Data.TaggedError("ExecOutputTooLarge")<{
  readonly provider: string;
  readonly reason: string;
}> {
  override get message() {
    return `${this.provider}: exec() stopped the command: ${this.reason}. Use spawn(), which streams the output`;
  }
}

export const resultOf =
  (provider: string) =>
  ({ ended, handle, stop }: Effect.Success<ReturnType<Sandbox["start"]>>) =>
    Effect.all(
      {
        exitCode: handle.exitStatus.pipe(Effect.map(exitCodeOf)),
        stderr: collectText(limitOutput(handle.stderr)),
        stdout: collectText(limitOutput(handle.stdout)),
      },
      { concurrency: "unbounded" }
    ).pipe(
      Effect.tap(ended),
      Effect.onError(() => stop),
      Effect.catchTag("OutputTooLarge", ({ message: reason }) =>
        Effect.fail(new ExecOutputTooLarge({ provider, reason }))
      )
    );
