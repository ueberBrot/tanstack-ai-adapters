import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { isPlatformError } from "effect/PlatformError";
import type { PlatformError } from "effect/PlatformError";
import type { ChildProcessHandle } from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import { collectText } from "../platform/exitStatus.ts";
import type { RulesRefused } from "../platform/rules.ts";
import { systemFailure } from "../platform/systemFailure.ts";

const endAll = "{ kill -9 -1; exit 125; } 2>/dev/null";

export const started = [
  `(while read -r _ _ state _ </proc/1/stat; do [ "$state" != S ] || exit 0; done; exit 1) || ${endAll}`,
  "trap : PIPE",
  "echo ok >&5",
  "trap - PIPE",
  "exec 5>&-",
  `(read -r _ <&6) || ${endAll}`,
  "exec 6<&-",
].join("\n");

export const infoFd = 3;

export const answerStart = Effect.fnUntraced(function* answerWhenStarted(
  handle: ChildProcessHandle
) {
  const isOpen = yield* Ref.make(true);

  const answer = (text: Stream.Stream<string>) =>
    Effect.when(
      text.pipe(
        Stream.encodeText,
        Stream.run(handle.getInputFd(6)),
        Effect.ignore
      ),
      Ref.getAndSet(isOpen, false)
    );

  yield* Effect.addFinalizer(() =>
    answer(Stream.empty).pipe(
      Effect.tap(
        Option.match({
          onNone: () => Effect.void,
          onSome: () => Effect.ignore(handle.kill({ killSignal: "SIGKILL" })),
        })
      )
    )
  );

  const isStarted = (yield* collectText(handle.getOutputFd(5))) !== "";

  if (isStarted) {
    yield* answer(Stream.make("go\n"));
  }

  return isStarted;
});

export const awaitStart = Effect.fnUntraced(function* untilStarted(
  handle: ChildProcessHandle
) {
  if (!(yield* answerStart(handle))) {
    yield* systemFailure("Unknown", {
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
