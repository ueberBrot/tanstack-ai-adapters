import * as Effect from "effect/Effect";
import { identity } from "effect/Function";
import * as Option from "effect/Option";

const stillOpenAfter = "4 seconds";

const messageOf = (cause: unknown) =>
  cause instanceof Error ? cause.message : "no error";

export const endOf = <A>(call: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: call, catch: messageOf }).pipe(
    Effect.match({ onFailure: identity<string>, onSuccess: () => "resolved" }),
    Effect.timeoutOption(stillOpenAfter),
    Effect.map(Option.getOrElse(() => "still open"))
  );
