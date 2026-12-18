import * as NodePath from "@effect/platform-node/NodePath";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import type { ExecutionResult, ToolBinding } from "@tanstack/ai-code-mode";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { createCoverageTracker, createTrace } from "vitest-spock";
import type { Trace } from "vitest-spock";
import { runSpockTrace } from "vitest-spock/node";

import { createAgentOsIsolateDriver } from "../src/index.ts";

const repositoryRoot = Path.Path.pipe(
  Effect.flatMap((path) =>
    path.fromFileUrl(new URL("../../..", import.meta.url))
  ),
  Effect.provide(NodePath.layer)
);

let repository = "";

const runName = Schema.Literals(["r1", "r2"]);
const callName = Schema.Literals(["c1", "c2"]);
const toolArgs = Schema.Struct({ call: callName, run: runName });

type RunName = typeof runName.Type;

type CallName = typeof callName.Type;

const failures = new Map([
  ["AbortError", { action: "stop", outcome: "Aborted" }],
  ["DisposedError", { action: "cut", outcome: "DisposedError" }],
  ["TimeoutError", { action: "time_out", outcome: "Timeout" }],
]);

const outcomeOf = ({ error, success, value }: ExecutionResult) => {
  if (success) {
    return {
      action: "succeed",
      outcome: Schema.is(callName)(value) ? { Returned: value } : "Value",
    };
  }

  return (
    failures.get(error?.name ?? "") ?? { action: "fail", outcome: error?.name }
  );
};

const coverage = createCoverageTracker();

const traceOutcome = async (trace: Trace) => {
  const report = await runSpockTrace(
    {
      model: "driver",
      ndjson: trace.toNdjson(),
      spec: "spec/isolate_agentos/driver.spock",
    },
    { rootDir: repository }
  );

  if (report.outcome.kind === "matches") {
    coverage.record(report, trace.lines());
  }

  return report.outcome;
};

const observe = async ({ timeout = 10_000 } = {}) => {
  const trace = createTrace({ disposes: 0, phase: "Absent" });

  const calls = new Map<
    CallName,
    {
      answer: PromiseWithResolvers<null>;
      finished: PromiseWithResolvers<null>;
      started: PromiseWithResolvers<null>;
    }
  >();

  const callOf = (name: CallName) => {
    const known = calls.get(name);

    if (known) {
      return known;
    }

    const created = {
      answer: Promise.withResolvers<null>(),
      finished: Promise.withResolvers<null>(),
      started: Promise.withResolvers<null>(),
    };

    calls.set(name, created);

    return created;
  };

  const wait: ToolBinding = {
    description: "Returns the name of its call once the test answers it",
    execute: async (args) => {
      const { call, run } = Schema.decodeUnknownSync(toolArgs)(args);
      const pending = callOf(call);

      trace.step("call_tool", [run, call]);

      pending.started.resolve(null);

      await pending.answer.promise;

      trace.step("finish_tool", [call]);

      pending.finished.resolve(null);

      return call;
    },
    inputSchema: { properties: {}, type: "object" },
    name: "wait",
  };

  const context = await createAgentOsIsolateDriver().createContext({
    bindings: { wait },
    timeout,
  });

  trace.step("create", { phase: "Live" });

  const reports = new Map<RunName, number>();
  let disposes = 0;
  let disposed = false;

  return {
    abort: (run: RunName, controller: AbortController) => {
      controller.abort();

      trace.step("abort", [run]);
    },
    answer: async (name: CallName) => {
      callOf(name).answer.resolve(null);

      await callOf(name).finished.promise;
    },
    dispose: async () => {
      disposes += 1;

      const wasDisposed = disposed;
      const disposal = context.dispose();

      trace.step("dispose", {
        disposes,
        phase: wasDisposed ? "Disposed" : "Disposing",
      });

      await disposal;

      disposed = true;

      if (wasDisposed) {
        trace.saw({ disposes, phase: "Disposed" });
      } else {
        trace.step("teardown", { phase: "Disposed" });
      }
    },
    execute: async (run: RunName, code: string, signal?: AbortSignal) => {
      trace.step("execute", [run]);

      const result = await context.execute(code, signal ? { signal } : {});

      const reported = (reports.get(run) ?? 0) + 1;
      const { action, outcome } = outcomeOf(result);

      reports.set(run, reported);

      trace.step(action, [run], {
        [`reports[${run}]`]: reported,
        [`runs[${run}]`]: { Reported: outcome },
      });

      return result;
    },
    started: async (name: CallName) => {
      await callOf(name).started.promise;
    },
    tornDown: () => disposed,
    trace,
  };
};

describe.concurrent("driver lifecycle against spec/isolate_agentos/driver.spock", () => {
  beforeAll(
    Effect.fnUntraced(function* findRepository() {
      repository = yield* repositoryRoot;
    })
  );

  afterAll(() => {
    const { leafActions } = coverage.snapshot();

    if (leafActions.length === 0) {
      throw new Error("spock reported no action of the spec");
    }

    coverage.assertCoverage({ requireActions: leafActions });
  });

  it("runs a program that returns the result of its second tool call, then disposes", async () => {
    const driver = await observe();

    const run = driver.execute(
      "r1",
      `
        await wait({ run: "r1", call: "c1" });
        return await wait({ run: "r1", call: "c2" });
      `
    );

    await driver.started("c1");

    await driver.answer("c1");

    await driver.started("c2");

    await driver.answer("c2");

    await run;

    await driver.dispose();

    await expect(traceOutcome(driver.trace)).resolves.toStrictEqual({
      kind: "matches",
    });
  });

  it("times out while a tool call is pending, then disposes", async () => {
    const driver = await observe({ timeout: 1000 });

    await driver.execute("r2", "return 1");

    const run = driver.execute(
      "r1",
      'return await wait({ run: "r1", call: "c1" })'
    );

    await Promise.race([
      driver.started("c1"),
      run.then((result) => {
        throw new Error(`r1 ended before it called c1: ${result.error?.name}`);
      }),
    ]);

    await run;

    await driver.dispose();

    await driver.answer("c1");

    await expect(traceOutcome(driver.trace)).resolves.toStrictEqual({
      kind: "matches",
    });
  });

  it("disposes while a tool call is pending", async () => {
    const driver = await observe();

    const run = driver.execute(
      "r1",
      'return await wait({ run: "r1", call: "c1" })'
    );

    await driver.started("c1");

    await driver.dispose();

    await driver.answer("c1");

    await run;

    await expect(traceOutcome(driver.trace)).resolves.toStrictEqual({
      kind: "matches",
    });
  });

  it("answers a tool call while dispose is still in flight", async () => {
    const driver = await observe();

    const run = driver.execute(
      "r1",
      'return await wait({ run: "r1", call: "c1" })'
    );

    await driver.started("c1");

    const disposal = driver.dispose();

    await driver.answer("c1");

    expect(driver.tornDown()).toBeFalsy();

    await Promise.all([run, disposal]);

    await expect(traceOutcome(driver.trace)).resolves.toStrictEqual({
      kind: "matches",
    });
  });

  it("aborts and disposes while a tool call is pending", async () => {
    const driver = await observe();

    const controller = new AbortController();

    const run = driver.execute(
      "r1",
      'return await wait({ run: "r1", call: "c1" })',
      controller.signal
    );

    await driver.started("c1");

    const disposal = driver.dispose();

    driver.abort("r1", controller);

    await Promise.all([run, disposal]);

    await driver.answer("c1");

    await expect(traceOutcome(driver.trace)).resolves.toStrictEqual({
      kind: "matches",
    });
  });

  it("disposes twice, then refuses to run", async () => {
    const driver = await observe();

    await driver.dispose();

    await driver.dispose();

    await driver.execute("r1", 'return await wait({ run: "r1", call: "c1" })');

    await expect(traceOutcome(driver.trace)).resolves.toStrictEqual({
      kind: "matches",
    });
  });
});
