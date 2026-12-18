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
import { hostWithPlatform, inSequence } from "../sandbox.test-utils.ts";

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

const everyFiberRan = async () => {
  await Effect.runPromise(Effect.repeat(Effect.yieldNow, { times: 100 }));
};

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

const endEvents = async (watcher: Watcher) => {
  watcher.hasEnded = true;

  await Effect.runPromise(Queue.end(watcher.events));
};

const explain = async (watcher: Watcher) => {
  await Effect.runPromise(
    Deferred.fail(watcher.reason, new RulesRefused({ message: "it ended" }))
  );

  await expect.poll(() => watcher.isLive).toBe(false);
};

const againstSpec = async (steps: readonly Step[]) => {
  const watchers = new Watchers();
  const { started } = watchers;

  const provider: SandboxProvider = controlledProvider(watchers);

  const box = await provider.create({});

  const opened = new Map<Call, Opened>();
  const answers: Promise<void>[] = [];

  let isReady = false;
  let deaths = 0;
  let probes = 0;

  const emitProbe = async () => {
    probes += 1;

    const probe = `sub/probe-${probes}`;

    const watcher = started.at(-1);

    if (watcher !== undefined) {
      Queue.offerUnsafe(watcher.events, Create({ path: probe }));
    }

    await everyFiberRan();

    return probe;
  };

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

  const observe = async () => {
    const probe = await emitProbe();

    const running = isReady ? "Ready" : "Starting";

    return {
      calls: Record.keys(folders).map((call) => [call, statusOf(call, probe)]),
      warnings: watchers.warnings,
      watcher: watchers.isRunning ? running : "Off",
      deaths,
    };
  };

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

  const watch = async (call: Call) => {
    const before = started.length;
    const open: Opened = { heard: new Set<string>(), isPending: true };

    opened.set(call, open);

    answers.push(openWatch(call, open));

    await Effect.runPromise(
      Effect.sync(() => started.length > before || !open.isPending).pipe(
        Effect.repeat({
          schedule: Schedule.spaced("5 millis"),
          until: (isOver) => isOver,
        }),
        Effect.timeoutOption(
          watchers.isRunning ? Duration.millis(500) : Duration.infinity
        )
      )
    );

    if (started.length === before) {
      return "share";
    }

    isReady = false;

    return "start";
  };

  const take = async (step: Step) => {
    if (step === "ready") {
      started.at(-1)?.onReady();

      isReady = true;

      await Promise.all(answers);

      return [step, []] as const;
    }

    if (step === "die" || step === "fail") {
      const watcher = started.at(-1);

      if (watcher !== undefined) {
        await endEvents(watcher);
      }

      if (step === "die") {
        deaths += 1;

        return [step, []] as const;
      }

      if (watcher !== undefined) {
        await explain(watcher);
      }

      await Promise.all(answers);

      return [step, []] as const;
    }

    if (step === "explain") {
      const dying = started.find(({ hasEnded, isLive }) => hasEnded && isLive);

      if (dying !== undefined) {
        await explain(dying);
      }

      return [step, []] as const;
    }

    const [kind, call] = step;

    if (kind === "watch") {
      return [await watch(call), [call]] as const;
    }

    await opened.get(call)?.stop?.();

    opened.delete(call);

    return [kind, [call]] as const;
  };

  try {
    await box.fs.mkdir("sub");

    const trace = createTrace(await observe());

    const actions: string[] = [];

    await inSequence(steps.length, async (at) => {
      const [action, args] = await take(steps[at] ?? "ready");

      actions.push(action);

      trace.step(action, [...args], await observe());
    });

    const { outcome, ...report } = await runSpockTrace(
      {
        model: "watch",
        ndjson: trace.toNdjson(),
        spec: "spec/sandbox_native/watch.spock",
      },
      { rootDir: repository }
    );

    coverage.record({ ...report, outcome }, trace.lines());

    if (outcome.kind === "matches") {
      matchedRuns.push(actions);
    }

    return outcome;
  } finally {
    await box.destroy();
  }
};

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

    it.each<{ readonly name: string; readonly steps: readonly Step[] }>([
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
    ])("$name", async ({ steps }) => {
      await expect(againstSpec(steps)).resolves.toStrictEqual({
        kind: "matches",
      });
    });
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

const inHost = async <A, E>(
  program: Effect.Effect<
    A,
    E,
    Layer.Success<typeof hostWithPlatform> | Scope.Scope
  >
) =>
  await Effect.runPromise(
    program.pipe(Effect.scoped, Effect.provide(hostWithPlatform))
  );

describe.skipIf(!isSupported)("the watcher of an fs.watch call", () => {
  it("is not shared any more once it ended, also when it ends in the moment it is ready", async () => {
    const watchers = new Watchers();

    const isResolved = await inHost(
      Effect.gen(function* watchAtDeath() {
        const watch = yield* folderWatchOf(watchers);

        const first = yield* Effect.forkChild(watch);
        const { events, onReady } = yield* firstWatcher(watchers);

        onReady();

        yield* Queue.fail(events, new RulesRefused({ message: "it ended" }));

        const late = yield* Effect.forkChild(watch, { startImmediately: true });

        yield* Fiber.join(first);

        yield* Effect.repeat(Effect.yieldNow, { times: 100 });

        return late.pollUnsafe() !== undefined;
      })
    );

    expect({ isResolved, started: watchers.started.length }).toStrictEqual({
      isResolved: false,
      started: 2,
    });
  });

  it("rejects the call when its watcher ends before it is ready", async () => {
    const exit = await inHost(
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
  });
});
