import type { SandboxHandle } from "@tanstack/ai-sandbox";
import * as Effect from "effect/Effect";
import { identity } from "effect/Function";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";

import { native } from "../../platform.test-utils.ts";
import { providerWith } from "../../sandbox.test-utils.ts";

const stillOpenAfter = "4 seconds";

const messageOf = (cause: unknown) =>
  cause instanceof Error ? cause.message : "no error";

export const endOf = <A>(call: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: call, catch: messageOf }).pipe(
    Effect.match({ onFailure: identity<string>, onSuccess: () => "resolved" }),
    Effect.timeoutOption(stillOpenAfter),
    Effect.map(Option.getOrElse(() => "still open"))
  );

export const destroyed = ({ id }: SandboxHandle) =>
  `${native.name}: sandbox ${id} was destroyed`;

export const openingPipes = Effect.fnUntraced(function* openingPipes() {
  const started = yield* Queue.unbounded<number>();

  let pipe: string | undefined;

  const provider = providerWith((platform) => ({
    fileCommand: (rules) => (command, surroundings) =>
      platform.fileCommand(rules)(
        pipe === undefined ? command : ["/bin/cat", "--", pipe],
        surroundings
      ),
    groupOf: (handle) =>
      Effect.tap(platform.groupOf(handle), () =>
        Queue.offer(started, handle.pid)
      ),
  }));

  return {
    provider,
    started,
    openInstead: (path: string | undefined) => {
      pipe = path;
    },
  };
});
