import { afterAll, describe, expect, it } from "@effect/vitest";
import type { SandboxProvider } from "@tanstack/ai-sandbox";
import type * as Cause from "effect/Cause";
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
import { RulesRefused } from "../../src/platform/rules.ts";
import { makeProvider } from "../../src/sandbox/provider.ts";
import { makeWorkspacePaths } from "../../src/workspace/paths.ts";
import { makeFolderWatch } from "../../src/workspace/watch.ts";
import { isSupported, native } from "../platform.test-utils.ts";
import { hostWithPlatform, inSequence } from "../sandbox.test-utils.ts";

const repository = new URL("../../../..", import.meta.url).pathname;

const coverage = createCoverageTracker();

const folders = { c1: ".", c2: "sub", c3: "/workspace" };

type Call = keyof typeof folders;

type Step =
  | "die"
  | "fail"
  | "ready"
  | readonly ["stop", Call]
  | readonly ["watch", Call];

interface Watcher {
  readonly events: Queue.Queue<
    FileSystem.WatchEvent,
    Cause.Done | RulesRefused
  >;
  readonly onReady: () => void;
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
  living = 0;
  warnings = 0;

  readonly live = Effect.acquireRelease(
    Effect.sync(() => {
      this.living += 1;
    }),
    () =>
      Effect.sync(() => {
        this.living -= 1;
      })
  );

  readonly logger = Logger.make(({ logLevel }) => {
    this.warnings += logLevel === "Warn" ? 1 : 0;
  });
}

const watchUnderControl = Effect.fnUntraced(function* watchUntilEnd(
  watchers: Watchers,
  onReady: () => void
) {
  const events = yield* Queue.unbounded<
    FileSystem.WatchEvent,
    Cause.Done | RulesRefused
  >();

  yield* watchers.live;

  watchers.started.push({ events, onReady });

  return Stream.fromQueue(events);
});

const controlledProvider = (watchers: Watchers) =>
  makeProvider(
    native.name,
    Layer.effect(
      Platform,
      Platform.useSync((platform) =>
        Platform.of({
          ...platform,
          watch: (_root, onReady) =>
            Stream.unwrap(watchUnderControl(watchers, onReady)),
        })
      )
    ).pipe(
      Layer.provide(native.layer),
      Layer.merge(Logger.layer([watchers.logger]))
    ),
    Result.getOrThrow(native.decodeOptions({}))
  );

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
      Queue.offerUnsafe(watcher.events, { _tag: "Create", path: probe });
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
      watcher: watchers.living > 0 ? running : "Off",
      deaths,
    };
  };

  const endWatcher = async () => {
    const watcher = started.at(-1);

    if (watcher !== undefined) {
      await Effect.runPromise(
        Queue.fail(watcher.events, new RulesRefused({ message: "it ended" }))
      );
    }

    await expect.poll(() => watchers.living).toBe(0);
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
          watchers.living > 0 ? Duration.millis(500) : Duration.infinity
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
      deaths += step === "die" ? 1 : 0;

      await endWatcher();

      if (step === "fail") {
        await Promise.all(answers);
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

    await inSequence(steps.length, async (at) => {
      const [action, args] = await take(steps[at] ?? "ready");

      trace.step(action, [...args], await observe());
    });

    const { outcome, ...report } = await runSpockTrace(
      {
        model: "watch",
        ndjson: trace.toNdjson(),
        spec: "spec/sandbox-native-watch.spock",
      },
      { rootDir: repository }
    );

    coverage.record({ ...report, outcome }, trace.lines());

    return outcome;
  } finally {
    await box.destroy();
  }
};

describe.skipIf(!isSupported)(
  "the fs.watch calls of one sandbox against spec/sandbox-native-watch.spock",
  () => {
    afterAll(() => {
      coverage.assertCoverage({
        requireActions: coverage.snapshot().leafActions,
      });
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
          ["watch", "c2"],
          "ready",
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
    const watch = yield* makeFolderWatch(
      yield* Effect.scope,
      yield* makeWorkspacePaths("/workspace", watchingRoot, "/sandbox/home", [])
    );

    return watch(watchingRoot, () => {}).pipe(
      Effect.provideServiceEffect(
        Platform,
        Platform.useSync((platform) =>
          Platform.of({
            ...platform,
            watch: (_root, onReady) =>
              Stream.unwrap(watchUnderControl(watchers, onReady)),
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
        const { events } = yield* firstWatcher(watchers);

        yield* Queue.end(events);

        return yield* Fiber.await(call);
      })
    );

    expect(exit._tag).toBe("Failure");
  });
});
