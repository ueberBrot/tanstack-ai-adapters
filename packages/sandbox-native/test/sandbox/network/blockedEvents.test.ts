import { afterAll, describe, expect, it } from "@effect/vitest";
import { EventType } from "@tanstack/ai";
import type { ChatMiddlewareContext } from "@tanstack/ai";
import type { SandboxHandle } from "@tanstack/ai-sandbox";
import * as Effect from "effect/Effect";
import * as Host from "effect/net/Host";
import * as Schema from "effect/Schema";
import { createCoverageTracker, createTrace } from "vitest-spock";
import { runSpockTrace } from "vitest-spock/node";

import { Blocked } from "../../../src/net/blocked.ts";
import type { BlockedRequest } from "../../../src/net/BlockedRequest.ts";
import { Networks } from "../../../src/platform/network.ts";
import {
  countSentEvent,
  startBlockedEvents,
  stopBlockedEvents,
} from "../../../src/sandbox/blockedEvents.ts";
import { acceptBridges } from "../../../src/sandbox/bridges.ts";
import { callListeners } from "../../../src/sandbox/onBlocked.ts";
import type { BlockedListener } from "../../../src/sandbox/onBlocked.ts";
import {
  isSupported,
  native,
  nativeSandbox,
} from "../../platform.test-utils.ts";
import type { NativeSandboxOptions } from "../../platform.test-utils.ts";
import { destroyAll } from "../../sandbox.test-utils.ts";
import { HeldRun, inSandbox } from "./blockedEvents.test-utils.ts";

const repository = new URL("../../../../..", import.meta.url).pathname;

const coverage = createCoverageTracker();

const eventLimit = 1000;

type Box = "b1" | "b2";

type Run = "r1" | "r2";

type End = "abort" | "fail" | "finish" | "leave";

type Step =
  | readonly [End | "send", Run]
  | readonly ["block", Box]
  | readonly ["start", Run, Box];

const blockedAt = (port: number) =>
  new Blocked({
    destination: Host.hostPortFromStringUnsafe(`a.test:${port}`),
    reason: "a.test is not on the allow-list",
  });

const openTwoBoxes = (options: NativeSandboxOptions = {}) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const provider = nativeSandbox(options);

      return await Promise.all([provider.create({}), provider.create({})]);
    }),
    destroyAll
  );

const againstSpec = Effect.fnUntraced(function* againstSpec(
  steps: readonly Step[]
) {
  const [b1, b2] = yield* openTwoBoxes();
  const boxes = { b1, b2 };

  const listeners = {
    b1: new Set<BlockedListener>(),
    b2: new Set<BlockedListener>(),
  };

  const runs = new Map<Run, HeldRun>();
  const owners = new Map<BlockedListener, Run>();
  const boxIds = new Map<Run, string>();
  const foreign: BlockedRequest[] = [];

  const trace = createTrace({ "listeners[b1]": [], "listeners[b2]": [] });

  const listening = (box: Box) =>
    [...listeners[box]].map((listener) => owners.get(listener));

  const observe = () => ({
    "listeners[b1]": listening("b1"),
    "listeners[b2]": listening("b2"),
  });

  for (const box of ["b1", "b2"] as const) {
    acceptBridges(boxes[box], {
      blockedListeners: listeners[box],
      bridgePorts: new Set(),
      network: Networks.Offline(),
      reportBlocked: true,
    });
  }

  const start = Effect.fnUntraced(function* start(run: Run, box: Box) {
    const held = new HeldRun(inSandbox(boxes[box]), native.bridge);

    runs.set(run, held);

    boxIds.set(run, boxes[box].id);

    yield* Effect.promise(async () => {
      await held.start();
    });

    for (const listener of listeners[box]) {
      if (!owners.has(listener)) {
        owners.set(listener, run);
      }
    }

    trace.step("start", [run, box], observe());
  });

  const read = Effect.fnUntraced(function* read(
    run: Run,
    advance: (held: HeldRun) => Promise<void>
  ) {
    const held = yield* Effect.fromNullishOr(runs.get(run));
    const before = held.events.length;

    yield* Effect.promise(async () => {
      await advance(held);
    });

    const { events } = held;

    for (const at of events.keys()) {
      if (at >= before) {
        trace.step("send", [run], { [`sent[${run}]`]: at + 1 });
      }
    }

    foreign.push(
      ...events.filter(({ sandboxId }) => sandboxId !== boxIds.get(run))
    );
  });

  let port = 0;

  for (const [action, on, box] of steps) {
    if (action === "start") {
      yield* start(on, box);
    } else if (action === "block") {
      port += 1;

      yield* callListeners(listeners[on])(blockedAt(port));

      trace.step("block", [on], observe());
    } else if (action === "send") {
      yield* read(on, async (held) => {
        await held.nextEvents(1);
      });
    } else {
      yield* read(on, async (held) => {
        await held[action]();
      });

      trace.step(action === "leave" ? "abort" : action, [on], observe());
    }
  }

  const { outcome, ...report } = yield* Effect.promise(
    async () =>
      await runSpockTrace(
        {
          model: "limits_of_the_code",
          ndjson: trace.toNdjson(),
          spec: "spec/sandbox_native/blocked_events.spock",
        },
        { rootDir: repository }
      )
  );

  coverage.record({ ...report, outcome }, trace.lines());

  return { foreign, outcome };
});

describe.skipIf(!isSupported)(
  "the events of chat() runs against spec/sandbox_native/blocked_events.spock",
  () => {
    afterAll(() => {
      coverage.assertCoverage({
        requireActions: coverage.snapshot().leafActions,
      });
    });

    it.live.each<{ readonly name: string; readonly steps: readonly Step[] }>([
      {
        name: "go to every run of the sandbox, and to no run of another one",
        steps: [
          ["start", "r1", "b1"],
          ["start", "r2", "b1"],
          ["block", "b1"],
          ["block", "b2"],
          ["send", "r1"],
          ["send", "r2"],
          ["finish", "r1"],
          ["block", "b1"],
          ["send", "r2"],
          ["finish", "r2"],
          ["block", "b1"],
        ],
      },
      {
        name: "stop with a run that aborts or fails, and start with the next run",
        steps: [
          ["block", "b1"],
          ["start", "r1", "b1"],
          ["block", "b1"],
          ["send", "r1"],
          ["abort", "r1"],
          ["block", "b1"],
          ["start", "r2", "b1"],
          ["block", "b1"],
          ["send", "r2"],
          ["fail", "r2"],
          ["block", "b1"],
        ],
      },
      {
        name: "stop when nobody reads the stream any more",
        steps: [
          ["start", "r1", "b1"],
          ["start", "r2", "b2"],
          ["block", "b1"],
          ["leave", "r1"],
          ["block", "b1"],
          ["block", "b2"],
          ["finish", "r2"],
          ["block", "b2"],
        ],
      },
    ])(
      "$name",
      Effect.fnUntraced(function* test({ steps }) {
        expect(yield* againstSpec(steps)).toStrictEqual({
          foreign: [],
          outcome: { kind: "matches" },
        });
      })
    );
  }
);

const requestOf = ({ id }: SandboxHandle, port: number) => ({
  host: "blocked.test",
  reason: "blocked.test is not on the allow-list",
  sandboxId: id,
  port,
});

describe.skipIf(!isSupported)("network.reportBlocked", () => {
  it.live(
    "puts each blocked request of a command into the stream while the run goes on, also when network.onBlocked hangs",
    Effect.fnUntraced(function* putsEachBlocked() {
      const calls: BlockedRequest[] = [];

      const [box, other] = yield* openTwoBoxes({
        network: {
          onBlocked: async (blocked) => {
            calls.push(blocked);

            await Promise.race<never>([]);
          },
          reportBlocked: true,
        },
      });

      const run = new HeldRun(inSandbox(box), native.bridge);

      yield* Effect.promise(async () => {
        await run.start();

        await other.process.exec("curl -s http://other.test/");

        await box.process.exec("curl -s 'http://blocked.test:[1-120]/'");

        await run.nextEvents(120);
      });

      const hasAnswered = run.has(EventType.TEXT_MESSAGE_START);

      yield* Effect.promise(async () => {
        await run.finish();

        await box.process.exec("curl -s http://late.test/");
      });

      expect(hasAnswered).toBeFalsy();

      expect(run.events).toStrictEqual(
        Array.from({ length: 120 }, (_, at) => requestOf(box, at + 1))
      );

      expect(
        calls.filter(({ sandboxId }) => sandboxId === box.id)
      ).toStrictEqual(run.events.slice(0, 100));
    })
  );

  it.live(
    "is off by default",
    Effect.fnUntraced(function* isOffByDefault() {
      const [box] = yield* openTwoBoxes();
      const run = new HeldRun(inSandbox(box), native.bridge);

      yield* Effect.promise(async () => {
        await run.start();

        await box.process.exec("curl -s http://blocked.test/");

        await run.finish();
      });

      expect(run.events).toStrictEqual([]);
    })
  );

  it.live(
    "sends one event for each request to a run that has the bridge middleware twice",
    Effect.fnUntraced(function* sendsOneEvent() {
      const [box] = yield* openTwoBoxes({ network: { reportBlocked: true } });
      const run = new HeldRun(inSandbox(box), native.bridge, native.bridge);

      yield* Effect.promise(async () => {
        await run.start();

        await box.process.exec("curl -s http://blocked.test/");

        await run.finish();
      });

      expect(run.events).toStrictEqual([requestOf(box, 80)]);
    })
  );
});

const fakeRun = () => {
  const queued: string[] = [];

  const emitCustomEvent: ChatMiddlewareContext["emitCustomEvent"] = (name) => {
    queued.push(name);
  };

  return { emitCustomEvent, queued };
};

const sentEvent = {
  name: "sandbox.network.blocked",
  type: EventType.CUSTOM,
  value: {},
} as const;

const Count = Schema.Int.check(Schema.isBetween({ maximum: 900, minimum: 0 }));

describe("the events that the reader of a run did not take yet", () => {
  it.prop(
    "are 1000 at most, and lose no request below that",
    [
      Schema.Array(Schema.Struct({ blocks: Count, reads: Count })).check(
        Schema.isMinLength(2),
        Schema.isMaxLength(6)
      ),
    ],
    ([rounds]) => {
      const run = fakeRun();
      const listeners = new Set<BlockedListener>();
      let waiting = 0;

      startBlockedEvents(run, "box", listeners);

      const isKept = rounds.every(({ blocks, reads }) => {
        for (let count = 0; count < blocks; count += 1) {
          for (const listener of listeners) {
            listener(blockedAt(1));
          }
        }

        waiting = Math.min(eventLimit, waiting + blocks);

        const isRight = run.queued.length === waiting;
        const read = run.queued.splice(0, reads);

        for (const _event of read) {
          countSentEvent(run, sentEvent);
        }

        waiting -= read.length;

        return isRight;
      });

      stopBlockedEvents(run);

      return isKept && listeners.size === 0;
    },
    { arbitrary: { runs: 30 } }
  );

  it("do not start in a run that is already over", () => {
    const run = fakeRun();
    const listeners = new Set<BlockedListener>();

    stopBlockedEvents(run);

    startBlockedEvents(run, "box", listeners);

    expect(listeners.size).toBe(0);
  });
});
