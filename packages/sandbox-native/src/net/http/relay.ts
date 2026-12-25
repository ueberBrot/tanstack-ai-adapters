import * as NodeSocket from "@effect/platform-node-shared/NodeSocket";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import { copyAll } from "./stream.ts";
import type { BytePull } from "./stream.ts";
import type { Destination } from "./writer.ts";

export const relay = Effect.fnUntraced(function* relayOneWay<E>(
  pull: BytePull,
  to: Destination<E>,
  first: string | Uint8Array
) {
  const writer = yield* to.writer;

  if (first.length > 0) {
    yield* writer.write(first);
  }

  yield* copyAll(pull, writer);
}, Effect.scoped);

const clientHasUnsentBytes = Effect.serviceOption(NodeSocket.NetSocket).pipe(
  Effect.map(Option.exists(({ writableLength }) => writableLength > 0))
);

export const arrivals = Effect.fnUntraced(function* arrivals(
  idleTimeout: Duration.Input
) {
  const pulls = yield* Ref.make(0);
  const count = Ref.update(pulls, (before) => before + 1);

  return {
    counted: (pull: BytePull) => Effect.tap(pull, () => count),
    untilIdle: Effect.gen(function* isIdle() {
      const before = yield* Ref.get(pulls);
      const hasUnread = yield* clientHasUnsentBytes;

      yield* Effect.sleep(idleTimeout);

      return !hasUnread && before === (yield* Ref.get(pulls));
    }).pipe(Effect.repeat({ until: (idle) => idle })),
  };
});
