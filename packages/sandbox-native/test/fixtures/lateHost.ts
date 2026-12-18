import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";

import { Listeners, makeSharedProxy } from "../../src/net/sharedProxy.ts";
import { policyOf } from "../net/sharedProxy.test-utils.ts";

const noTimeLeft: Clock.Clock = {
  currentTimeMillis: Effect.succeed(0),
  currentTimeMillisUnsafe: () => 0,
  currentTimeNanos: Effect.succeed(0n),
  currentTimeNanosUnsafe: () => 0n,
  monotonicTimeNanos: Effect.succeed(0n),
  monotonicTimeNanosUnsafe: () => 0n,
  sleep: () => Effect.void,
};

const program = Effect.gen(function* attachLate() {
  const channel = yield* Config.Literals(["closed", "open"], "HOST_CHANNEL");

  const proxy = yield* makeSharedProxy();
  const sandbox = yield* Scope.make();

  yield* proxy
    .attach(policyOf("127.0.0.1"), Listeners.Tcp())
    .pipe(
      Scope.provide(sandbox),
      Effect.provideService(Clock.Clock, noTimeLeft)
    );

  if (channel === "closed") {
    yield* Scope.close(sandbox, Exit.void);
  }

  yield* Console.log(`${channel} channel`);
});

await Effect.runPromise(
  program.pipe(Scope.provide(Effect.runSync(Scope.make())))
);
