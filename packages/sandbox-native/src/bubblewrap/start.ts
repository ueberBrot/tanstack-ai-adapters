import * as Effect from "effect/Effect";
import { isPlatformError, systemError } from "effect/PlatformError";
import type { PlatformError } from "effect/PlatformError";
import type { ChildProcessHandle } from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";

import { collectText } from "../sandbox/exitStatus.ts";
import type { RulesRefused } from "../sandbox/rules.ts";

export const started = [
  '(while read -r _ _ state _ </proc/1/stat && [ "$state" != S ]; do :; done)',
  "trap : PIPE",
  "echo ok >&5",
  "trap - PIPE",
  "exec 5>&-",
  "(read -r _ <&6) || { kill -s KILL -- -1; exit 125; }",
  "exec 6<&-",
].join("\n");

export const infoFd = 3;

export const answerStart = Effect.fnUntraced(function* answerWhenStarted(
  handle: ChildProcessHandle
) {
  const isStarted = (yield* collectText(handle.getOutputFd(5))) !== "";

  if (isStarted) {
    yield* Stream.make("go\n").pipe(
      Stream.encodeText,
      Stream.run(handle.getInputFd(6)),
      Effect.ignore
    );
  }

  return isStarted;
});

export const awaitStart = Effect.fnUntraced(function* untilStarted(
  handle: ChildProcessHandle
) {
  if (!(yield* answerStart(handle))) {
    yield* systemError({
      _tag: "Unknown",
      description: yield* collectText(handle.stderr),
      method: "start",
      module: "bubblewrap",
    });
  }
});

export const canStartAgain = (error: PlatformError | RulesRefused) =>
  isPlatformError(error) &&
  error.reason.method !== "spawn" &&
  error.reason.description?.startsWith("bwrap: execvp ") !== true;
