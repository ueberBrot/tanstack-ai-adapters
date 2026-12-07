import { fc, it as propertyIt } from "@fast-check/vitest";
import type { ToolBinding } from "@tanstack/ai-code-mode";
import { describe, expect, it } from "vite-plus/test";

import { createDriver } from "./support/driver.ts";

const binding = (
  name: string,
  respond: (
    args: Parameters<ToolBinding["execute"]>[0]
  ) => Awaited<ReturnType<ToolBinding["execute"]>>
) =>
  ({
    description: name,
    execute: async (args) => await respond(args),
    inputSchema: { properties: {}, type: "object" },
    name,
  }) satisfies ToolBinding;

const run = async (
  code: string,
  {
    bindings = [],
    signal,
    timeout = 10_000,
  }: {
    bindings?: ToolBinding[];
    signal?: AbortSignal;
    timeout?: number;
  } = {}
) => {
  const context = await createDriver().createContext({
    bindings: Object.fromEntries(bindings.map((tool) => [tool.name, tool])),
    timeout,
  });

  try {
    return await context.execute(code, signal ? { signal } : {});
  } finally {
    await context.dispose();
  }
};

describe("driver contract", () => {
  it("returns the value of async code", async () => {
    await expect(
      run("const x = await Promise.resolve(40); return x + 2")
    ).resolves.toMatchObject({ success: true, value: 42 });
  });

  it("runs tool calls in parallel", async () => {
    const bothStarted = Promise.withResolvers<null>();
    const started: unknown[] = [];

    const double = binding("double", async (args) => {
      started.push(args);

      if (started.length === 2) {
        bothStarted.resolve(null);
      }

      await bothStarted.promise;

      return Number(args) * 2;
    });

    await expect(
      run("return await Promise.all([double(1), double(2)])", {
        bindings: [double],
      })
    ).resolves.toMatchObject({ success: true, value: [2, 4] });
  });

  propertyIt.prop([fc.json()])(
    "keeps every JSON value intact between host and sandbox",
    async (json) => {
      const value: unknown = JSON.parse(json);
      const saved: unknown[] = [];
      const load = binding("load", () => value);
      const save = binding("save", (args) => saved.push(args));

      const result = await run(
        "const value = await load({}); await save(value); return value",
        { bindings: [load, save] }
      );

      expect(result).toMatchObject({ success: true });
      expect(result.value).toStrictEqual(value);
      expect(saved).toStrictEqual([value]);
    }
  );

  it("reports the error of a failed tool", async () => {
    const fail = binding("fail", () => {
      throw new Error("no stock");
    });

    const result = await run("return await fail({})", { bindings: [fail] });

    expect(result.success).toBeFalsy();
    expect(result.error?.message).toContain("no stock");
  });

  it.each(["return (", "throw new Error('boom')"])(
    "reports broken code: %s",
    async (code) => {
      const result = await run(code);

      expect(result.success).toBeFalsy();
      expect(result.error?.message).toBeTruthy();
    }
  );

  it("captures console output", async () => {
    await expect(
      run("console.log('hello'); console.error('oops')")
    ).resolves.toMatchObject({ logs: ["hello", "ERROR: oops"] });
  });

  it("stops an endless loop at the timeout", async () => {
    await expect(
      run("while (true) {}", { timeout: 200 })
    ).resolves.toMatchObject({
      error: { name: "TimeoutError" },
      success: false,
    });
  });

  it("stops a waiting program when the signal aborts", async () => {
    const controller = new AbortController();

    const wait = binding("wait", async () => {
      controller.abort();

      return await Promise.withResolvers().promise;
    });

    await expect(
      run("return await wait({})", {
        bindings: [wait],
        signal: controller.signal,
      })
    ).resolves.toMatchObject({ error: { name: "AbortError" }, success: false });
  });

  it("refuses to run after dispose", async () => {
    const context = await createDriver().createContext({ bindings: {} });

    await context.dispose();

    await expect(context.execute("return 1")).resolves.toMatchObject({
      error: { name: "DisposedError" },
      success: false,
    });
  });

  it("does not share globals between contexts", async () => {
    await run("globalThis.leak = 'a'; Object.prototype.leak = 'a'");

    await expect(run("return typeof leak")).resolves.toMatchObject({
      value: "undefined",
    });

    expect({}).not.toHaveProperty("leak");
  });
});
