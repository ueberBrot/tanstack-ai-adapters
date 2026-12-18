import { afterAll, describe, expect, it } from "@effect/vitest";
import type { SandboxProvider } from "@tanstack/ai-sandbox";
import type * as Cause from "effect/Cause";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { createCoverageTracker, createTrace } from "vitest-spock";
import { runSpockTrace } from "vitest-spock/node";

import { Platform } from "../../src/platform/platform.ts";
import type { WatchHooks } from "../../src/platform/platform.ts";
import { RulesRefused } from "../../src/platform/rules.ts";
import { createProvider } from "../../src/sandbox/provider.ts";
import { createFolderWatch } from "../../src/workspace/watch.ts";
import { createWorkspacePaths } from "../../src/workspace/workspacePaths.ts";
import { isSupported, native } from "../platform.test-utils.ts";
import { eventually, hostWithPlatform } from "../sandbox.test-utils.ts";

const { Create } = Data.taggedEnum<FileSystem.WatchEvent>();

const repository = new URL("../../../..", import.meta.url).pathname;

const coverage = createCoverageTracker();

const matchedRuns: (readonly string[])[] = [];

const watchesBetweenDeathAndExplain = (actions: readonly string[]) =>
  actions.some((died, at) => {
    const explained = actions.indexOf("explain", at);

    return (
      died === "die" &&
      explained !== -1 &&
      actions
        .slice(at, explained)
        .some((action) => action === "start" || action === "share")
    );
  });

const folders = { c1: ".", c2: "sub", c3: "/workspace" };

type Call = keyof typeof folders;

type Step =
  | "die"
  | "explain"
  | "fail"
  | "ready"
  | readonly ["stop", Call]
  | readonly ["watch", Call];

interface Watcher {
  readonly events: Queue.Queue<
    FileSystem.WatchEvent,
    Cause.Done | RulesRefused
  >;
  hasEnded: boolean;
  isLive: boolean;
  readonly onReady: () => void;
  readonly reason: Deferred.Deferred<undefined, RulesRefused>;
}

interface Opened {
  readonly heard: Set<string>;
  isPending: boolean;
  stop?: (() => Promise<void>) | undefined;
}

const everyFiberRan = Effect.fnUntraced(function* everyFiberRan() {
  yield* Effect.repeat(Effect.yieldNow, { times: 100 });
});

class Watchers {
  readonly started: Watcher[] = [];
  warnings = 0;

  get isRunning() {
    return this.started.some(({ hasEnded, isLive }) => isLive && !hasEnded);
  }

  readonly logger = Logger.make(({ logLevel }) => {
    this.warnings += logLevel === "Warn" ? 1 : 0;
  });
}

const watchUnderControl = Effect.fnUntraced(function* watchUntilEnd(
  watchers: Watchers,
  { onEnd, onReady }: WatchHooks
) {
  const watcher: Watcher = {
    events: yield* Queue.unbounded<
      FileSystem.WatchEvent,
      Cause.Done | RulesRefused
    >(),
    hasEnded: false,
    isLive: true,
    reason: yield* Deferred.make<undefined, RulesRefused>(),
    onReady,
  };

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      watcher.isLive = false;
    })
  );

  watchers.started.push(watcher);

  return Stream.fromQueue(watcher.events).pipe(
    Stream.concat(
      Stream.fromEffectDrain(
        Effect.andThen(onEnd, Deferred.await(watcher.reason))
      )
    )
  );
});

const controlledProvider = (watchers: Watchers) =>
  createProvider(
    native.name,
    Layer.effect(
      Platform,
      Platform.useSync((platform) =>
        Platform.of({
          ...platform,
          watch: (_root, hooks) =>
            Stream.unwrap(watchUnderControl(watchers, hooks)),
        })
      )
    ).pipe(
      Layer.provide(native.layer),
      Layer.merge(Logger.layer([watchers.logger]))
    ),
    Result.getOrThrow(native.decodeOptions({}))
  );

const endEvents = Effect.fnUntraced(function* endEvents(watcher: Watcher) {
  watcher.hasEnded = true;

  yield* Queue.end(watcher.events);
});

const explain = Effect.fnUntraced(function* explain(watcher: Watcher) {
  yield* Deferred.fail(
    watcher.reason,
    new RulesRefused({ message: "it ended" })
  );

  yield* eventually(
    Effect.sync(() => watcher.isLive),
    (isLive) => !isLive,
    "1 second"
  );
});

const againstSpec = Effect.fnUntraced(function* againstSpec(
  steps: readonly Step[]
) {
  const watchers = new Watchers();
  const { started } = watchers;

  const provider: SandboxProvider = controlledProvider(watchers);

  const box = yield* Effect.promise(async () => await provider.create({}));

  const opened = new Map<Call, Opened>();
  const answers: Promise<void>[] = [];

  let isReady = false;
  let deaths = 0;
  let probes = 0;

  const emitProbe = Effect.fnUntraced(function* emitProbe() {
    probes += 1;

    const probe = `sub/probe-${probes}`;

    const watcher = started.at(-1);

    if (watcher !== undefined) {
      Queue.offerUnsafe(watcher.events, Create({ path: probe }));
    }

    yield* everyFiberRan();

    return probe;
  });

  const statusOf = (call: Call, probe: string) => {
    const open = opened.get(call);

    if (open === undefined) {
      return "Idle";
    }

    if (open.isPending) {
      return "Waiting";
    }

    return open.heard.has(probe) ? "Watching" : "Deaf";
  };

  const observe = Effect.fnUntraced(function* observe() {
    const probe = yield* emitProbe();

    const running = isReady ? "Ready" : "Starting";

    return {
      calls: Record.keys(folders).map((call) => [call, statusOf(call, probe)]),
      warnings: watchers.warnings,
      watcher: watchers.isRunning ? running : "Off",
      deaths,
    };
  });

  const openWatch = async (call: Call, open: Opened) => {
    try {
      const handle = await box.fs.watch?.(folders[call], ({ path }) => {
        open.heard.add(path.slice(path.indexOf("sub/")));
      });

      open.isPending = false;
      open.stop = handle?.stop;
    } catch {
      opened.delete(call);
    }
  };

  const watch = Effect.fnUntraced(function* watch(call: Call) {
    const before = started.length;
    const open: Opened = { heard: new Set<string>(), isPending: true };

    opened.set(call, open);

    answers.push(openWatch(call, open));

    yield* Effect.sync(() => started.length > before || !open.isPending).pipe(
      Effect.repeat({
        schedule: Schedule.spaced("5 millis"),
        until: (isOver) => isOver,
      }),
      Effect.timeoutOption(
        watchers.isRunning ? Duration.millis(500) : Duration.infinity
      )
    );

    if (started.length === before) {
      return "share";
    }

    isReady = false;

    return "start";
  });

  const take = Effect.fnUntraced(function* take(step: Step) {
    if (step === "ready") {
      started.at(-1)?.onReady();

      isReady = true;

      yield* Effect.promise(async () => {
        await Promise.all(answers);
      });

      return [step, []] as const;
    }

    if (step === "die" || step === "fail") {
      const watcher = started.at(-1);

      if (watcher !== undefined) {
        yield* endEvents(watcher);
      }

      if (step === "die") {
        deaths += 1;

        return [step, []] as const;
      }

      if (watcher !== undefined) {
        yield* explain(watcher);
      }

      yield* Effect.promise(async () => {
        await Promise.all(answers);
      });

      return [step, []] as const;
    }

    if (step === "explain") {
      const dying = started.find(({ hasEnded, isLive }) => hasEnded && isLive);

      if (dying !== undefined) {
        yield* explain(dying);
      }

      return [step, []] as const;
    }

    const [kind, call] = step;

    if (kind === "watch") {
      return [yield* watch(call), [call]] as const;
    }

    yield* Effect.promise(async () => {
      await opened.get(call)?.stop?.();
    });

    opened.delete(call);

    return [kind, [call]] as const;
  });

  try {
    yield* Effect.promise(async () => {
      await box.fs.mkdir("sub");
    });

    const trace = createTrace(yield* observe());

    const actions: string[] = [];

    yield* Effect.forEach(
      steps,
      Effect.fnUntraced(function* takeStep(step) {
        const [action, args] = yield* take(step);

        actions.push(action);

        trace.step(action, [...args], yield* observe());
      }),
      { discard: true }
    );

    const { outcome, ...report } = yield* Effect.promise(
      async () =>
        await runSpockTrace(
          {
            model: "watch",
            ndjson: trace.toNdjson(),
            spec: "spec/sandbox_native/watch.spock",
          },
          { rootDir: repository }
        )
    );

    coverage.record({ ...report, outcome }, trace.lines());

    if (outcome.kind === "matches") {
      matchedRuns.push(actions);
    }

    return outcome;
  } finally {
    yield* Effect.promise(async () => {
      await box.destroy();
    });
  }
});

describe("the gate on a watch call between die and explain", () => {
  it.each<{
    readonly actions: readonly string[];
    readonly counts: boolean;
    readonly name: string;
  }>([
    {
      actions: ["start", "ready", "die", "share", "explain"],
      counts: true,
      name: "counts a share between die and explain",
    },
    {
      actions: ["start", "ready", "die", "start", "explain"],
      counts: true,
      name: "counts a start between die and explain",
    },
    {
      actions: ["start", "ready", "die", "explain", "start"],
      counts: false,
      name: "does not count a start after explain",
    },
    {
      actions: ["start", "ready", "die", "start", "ready"],
      counts: false,
      name: "does not count a start after die when no explain follows",
    },
    {
      actions: ["start", "ready", "share", "explain"],
      counts: false,
      name: "does not count a share when no watcher died",
    },
    {
      actions: [
        "start",
        "ready",
        "die",
        "explain",
        "start",
        "ready",
        "die",
        "share",
        "explain",
      ],
      counts: true,
      name: "counts a share between a later die and its explain",
    },
  ])("$name", ({ actions, counts }) => {
    expect(watchesBetweenDeathAndExplain(actions)).toBe(counts);
  });
});

describe.skipIf(!isSupported)(
  "the fs.watch calls of one sandbox against spec/sandbox_native/watch.spock",
  () => {
    afterAll(() => {
      coverage.assertCoverage({
        requireActions: coverage.snapshot().leafActions,
      });

      if (!matchedRuns.some(watchesBetweenDeathAndExplain)) {
        throw new Error(
          "no matched trace has a watch call between die and explain"
        );
      }
    });

    it.live.each<{ readonly name: string; readonly steps: readonly Step[] }>([
      {
        name: "share one watcher until the last of them stops",
        steps: [
          ["watch", "c1"],
          ["watch", "c2"],
          "ready",
          ["watch", "c3"],
          ["stop", "c1"],
          ["stop", "c3"],
          ["stop", "c2"],
        ],
      },
      {
        name: "get a new watcher after the first one died with a warning, and keep it when a call from before stops",
        steps: [
          ["watch", "c1"],
          "ready",
          "die",
          "explain",
          ["watch", "c2"],
          "ready",
          ["stop", "c1"],
          ["stop", "c2"],
        ],
      },
      {
        name: "get a new watcher also for a call between the death of the first one and the moment the provider read why it died",
        steps: [
          ["watch", "c1"],
          "ready",
          "die",
          ["watch", "c2"],
          "ready",
          "explain",
          ["stop", "c1"],
          ["stop", "c2"],
        ],
      },
      {
        name: "reject when the watcher ends before it is ready, and start another one the next time",
        steps: [
          ["watch", "c1"],
          "fail",
          ["watch", "c1"],
          "ready",
          ["stop", "c1"],
        ],
      },
    ])(
      "$name",
      Effect.fnUntraced(function* test({ steps }) {
        expect(yield* againstSpec(steps)).toStrictEqual({
          kind: "matches",
        });
      })
    );
  }
);

const watchingRoot = "/sandbox/workspace";

const folderWatchOf = Effect.fnUntraced(
  function* folderWatch(watchers: Watchers) {
    const watch = yield* createFolderWatch(
      yield* Effect.scope,
      yield* createWorkspacePaths(
        "/workspace",
        watchingRoot,
        "/sandbox/home",
        []
      )
    );

    return watch(watchingRoot, () => {}).pipe(
      Effect.provideServiceEffect(
        Platform,
        Platform.useSync((platform) =>
          Platform.of({
            ...platform,
            watch: (_root, hooks) =>
              Stream.unwrap(watchUnderControl(watchers, hooks)),
          })
        )
      )
    );
  },
  Effect.provide(Logger.layer([]))
);

const firstWatcher = (watchers: Watchers) =>
  Effect.suspend(() => Effect.fromNullishOr(watchers.started[0])).pipe(
    Effect.retry({ schedule: Schedule.spaced("1 millis") })
  );

const inHost = Effect.fnUntraced(function* inHost<A, E>(
  program: Effect.Effect<
    A,
    E,
    Layer.Success<typeof hostWithPlatform> | Scope.Scope
  >
) {
  return yield* program.pipe(Effect.scoped, Effect.provide(hostWithPlatform));
});

describe.skipIf(!isSupported)("the watcher of an fs.watch call", () => {
  it.live(
    "is not shared any more once it ended, also when it ends in the moment it is ready",
    Effect.fnUntraced(function* isNotSharedAny() {
      const watchers = new Watchers();

      const isResolved = yield* inHost(
        Effect.gen(function* watchAtDeath() {
          const watch = yield* folderWatchOf(watchers);

          const first = yield* Effect.forkChild(watch);
          const { events, onReady } = yield* firstWatcher(watchers);

          onReady();

          yield* Queue.fail(events, new RulesRefused({ message: "it ended" }));

          const late = yield* Effect.forkChild(watch, {
            startImmediately: true,
          });

          yield* Fiber.join(first);

          yield* Effect.repeat(Effect.yieldNow, { times: 100 });

          return late.pollUnsafe() !== undefined;
        })
      );

      expect({ isResolved, started: watchers.started.length }).toStrictEqual({
        isResolved: false,
        started: 2,
      });
    })
  );

  it.live(
    "rejects the call when its watcher ends before it is ready",
    Effect.fnUntraced(function* rejectsTheCallWhen() {
      const exit = yield* inHost(
        Effect.gen(function* endBeforeReady() {
          const watchers = new Watchers();
          const watch = yield* folderWatchOf(watchers);

          const call = yield* Effect.forkChild(watch);
          const { events, reason } = yield* firstWatcher(watchers);

          yield* Queue.end(events);

          yield* Deferred.succeed(reason, undefined);

          return yield* Fiber.await(call);
        })
      );

      expect(exit._tag).toBe("Failure");
    })
  );
});
