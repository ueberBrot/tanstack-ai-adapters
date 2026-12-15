import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RcMap from "effect/RcMap";
import * as Semaphore from "effect/Semaphore";

export class Locks extends Context.Service<
  Locks,
  RcMap.RcMap<string, Semaphore.Semaphore>
>()("@ueberbrot/tanstack-ai-sandbox-native/sandbox/Locks") {
  static readonly layer = Layer.effect(
    Locks,
    RcMap.make<string, Semaphore.Semaphore, never, never>({
      lookup: () => Semaphore.make(1),
    })
  );
}

export const oneAtATime = Effect.fnUntraced(function* waitForKey<A, E, R>(
  key: string,
  effect: Effect.Effect<A, E, R>
) {
  const locks = yield* Locks;

  return yield* Effect.scoped(
    Effect.flatMap(RcMap.get(locks, key), (permit) => permit.withPermit(effect))
  );
});
