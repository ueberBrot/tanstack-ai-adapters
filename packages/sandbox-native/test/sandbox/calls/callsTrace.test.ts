import { afterAll, describe, expect, it } from "@effect/vitest";
import type { SandboxHandle } from "@tanstack/ai-sandbox";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Record from "effect/Record";
import { createCoverageTracker, createTrace } from "vitest-spock";
import { runSpockTrace } from "vitest-spock/node";

import { isSupported } from "../../platform.test-utils.ts";
import { destroyWhenScopeCloses } from "../../sandbox.test-utils.ts";
import {
  rejection,
  runInBox,
  workspaceOf,
} from "../copies/copies.test-utils.ts";
import { destroyed, endOf, openingPipes } from "./calls.test-utils.ts";

const repository = new URL("../../../../..", import.meta.url).pathname;

const coverage = createCoverageTracker();

const reads = {
  c1: async ({ fs }: SandboxHandle, signal: AbortSignal) =>
    await fs.read("c1", { signal }),
  c2: async ({ fs }: SandboxHandle, signal: AbortSignal) =>
    await fs.readBytes("c2", { signal }),
  c3: async ({ fs }: SandboxHandle, signal: AbortSignal) => {
    await fs.write("c3", "text", { signal });
  },
};

type Call = keyof typeof reads;

type Step =
  | "destroy"
  | readonly ["finish" | "start", Call]
  | readonly ["start_after_destroy" | "start_at_pipe", Call];

const statusOf = (box: SandboxHandle, end: string) => {
  if (end.endsWith("failed: not a regular file")) {
    return "Refused";
  }

  if (end === destroyed(box)) {
    return "Ended";
  }

  return end === "resolved" ? "Resolved" : end;
};

const againstSpec = Effect.fnUntraced(function* againstSpec(
  steps: readonly Step[]
) {
  const { openInstead, provider, started } = yield* openingPipes();

  const box: SandboxHandle = yield* destroyWhenScopeCloses(
    async () => await provider.create({})
  );

  yield* runInBox(box, "mkfifo c1 c2 c3");

  const statuses = new Map<Call, string>();
  const open = new Map<Call, Fiber.Fiber<string>>();

  const settle = Effect.fnUntraced(function* settle(call: Call) {
    const fiber = open.get(call);

    if (fiber !== undefined) {
      statuses.set(call, statusOf(box, yield* Fiber.join(fiber)));
    }

    open.delete(call);
  });

  const begin = Effect.fnUntraced(function* begin(call: Call) {
    open.set(
      call,
      yield* Effect.forkChild(
        endOf(async (signal) => await reads[call](box, signal))
      )
    );
  });

  const observe = Effect.fnUntraced(function* observe() {
    const live = yield* rejection(async () => await box.process.exec("true"));

    return {
      calls: Record.keys(reads).map((call) => [
        call,
        open.has(call) ? "Open" : (statuses.get(call) ?? "Idle"),
      ]),
      gone: live !== "resolved",
    };
  });

  const take = Effect.fnUntraced(function* take(step: Step) {
    if (step === "destroy") {
      yield* Effect.promise(async () => {
        await box.destroy();
      });

      yield* Effect.forEach([...open.keys()], settle, { discard: true });

      return [step, []] as const;
    }

    const [action, call] = step;

    if (action === "finish") {
      yield* runInBox(box, `echo text > ${call}`);

      yield* settle(call);
    } else if (action === "start") {
      yield* Queue.clear(started);

      openInstead(`${workspaceOf(box)}/${call}`);

      yield* begin(call);

      yield* Queue.take(started);

      openInstead(undefined);
    } else {
      yield* begin(call);

      yield* settle(call);
    }

    return [action, [call]] as const;
  });

  const trace = createTrace(yield* observe());

  yield* Effect.forEach(
    steps,
    Effect.fnUntraced(function* takeStep(step) {
      const [action, args] = yield* take(step);

      trace.step(action, [...args], yield* observe());
    }),
    { discard: true }
  );

  const { outcome, ...report } = yield* Effect.promise(
    async () =>
      await runSpockTrace(
        {
          model: "calls",
          ndjson: trace.toNdjson(),
          spec: "spec/sandbox_native/calls.spock",
        },
        { rootDir: repository }
      )
  );

  coverage.record({ ...report, outcome }, trace.lines());

  return outcome;
});

describe.skipIf(!isSupported)(
  "the sandbox.fs calls of one sandbox against spec/sandbox_native/calls.spock",
  () => {
    afterAll(() => {
      coverage.assertCoverage({
        requireActions: coverage.snapshot().leafActions,
      });
    });

    it.live.each<{ readonly name: string; readonly steps: readonly Step[] }>([
      {
        name: "refuse a pipe, wait at one that took the place of the file, and end with destroy()",
        steps: [
          ["start_at_pipe", "c1"],
          ["start", "c2"],
          ["start", "c3"],
          ["finish", "c2"],
          ["start", "c1"],
          "destroy",
          ["start_after_destroy", "c2"],
        ],
      },
      {
        name: "refuse a pipe in every method that opens a file, and reject after destroy()",
        steps: [
          ["start_at_pipe", "c1"],
          ["start_at_pipe", "c2"],
          ["start_at_pipe", "c3"],
          "destroy",
          ["start_after_destroy", "c1"],
          ["start_after_destroy", "c2"],
          ["start_after_destroy", "c3"],
        ],
      },
    ])(
      "$name",
      Effect.fnUntraced(function* test({ steps }) {
        expect(yield* againstSpec(steps)).toStrictEqual({ kind: "matches" });
      })
    );
  }
);
