import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import type { IsolateContext, ToolBinding } from "@tanstack/ai-code-mode";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FiberSet from "effect/FiberSet";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";

import { createAgentOsIsolateDriver } from "../src/index.ts";

const bindingRuntime = FiberSet.makeRuntimePromise();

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
    warm = false,
  }: {
    bindings?: ToolBinding[];
    signal?: AbortSignal;
    timeout?: number;
    warm?: boolean;
  } = {}
) => {
  const context = await createAgentOsIsolateDriver().createContext({
    bindings: Record.fromIterableBy(bindings, (tool) => tool.name),
    timeout,
  });

  try {
    if (warm) {
      await context.execute("return 1");
    }

    return await context.execute(code, signal ? { signal } : {});
  } finally {
    await context.dispose();
  }
};

const anyText = Schema.declare(Predicate.isString, {
  toCodecArbitrary: () =>
    Schema.link<string>()(
      Schema.Array(
        Schema.Union([
          Schema.Int.check(Schema.isBetween({ maximum: 0xff_ff, minimum: 0 })),
          Schema.Int.check(
            Schema.isBetween({ maximum: 0xdf_ff, minimum: 0xd8_00 })
          ),
        ])
      ),
      {
        decode: SchemaGetter.transform((units) =>
          String.fromCodePoint(...units)
        ),
        encode: SchemaGetter.forbiddenEncoding,
      }
    ),
});

const jsonValue: Schema.Codec<Schema.Json> = Schema.Union([
  Schema.Null,
  Schema.Finite.check(Schema.makeFilter((number) => !Object.is(number, -0))),
  Schema.Boolean,
  anyText,
  Schema.Array(Schema.suspend(() => jsonValue)),
  Schema.declare(
    (input): input is Schema.JsonObject => Predicate.isObject(input),
    {
      toCodecArbitrary: () =>
        Schema.link<Schema.JsonObject>()(
          Schema.Array(
            Schema.Tuple([anyText, Schema.suspend(() => jsonValue)])
          ),
          {
            decode: SchemaGetter.transform(Object.fromEntries),
            encode: SchemaGetter.forbiddenEncoding,
          }
        ),
    }
  ),
]);

const property = { arbitrary: { runs: 100 }, timeout: 30_000 };

const intact = (value: Schema.Json) => ({
  returned: value,
  saved: [value],
  success: true,
});

const openJsonExchange = async () => {
  let loaded: Schema.Json = null;
  let saved: unknown[] = [];

  const context = await createAgentOsIsolateDriver().createContext({
    bindings: {
      load: binding("load", () => loaded),
      save: binding("save", (args) => saved.push(args)),
    },
  });

  return {
    dispose: async () => {
      await context.dispose();
    },
    send: async (value: Schema.Json) => {
      loaded = value;

      saved = [];

      const { success, value: returned } = await context.execute(
        "const value = await load({}); await save(value); return value"
      );

      return { returned, saved, success };
    },
  };
};

describe.concurrent("driver contract", () => {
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

  it.each<{ code: string; value?: unknown }>([
    { code: "return undefined" },
    { code: "return null", value: null },
    { code: String.raw`return "\ud800"`, value: "\uD800" },
  ])("returns the value of: $code", async ({ code, value }) => {
    const result = await run(code);

    expect(result.success).toBeTruthy();
    expect(result.value).toStrictEqual(value);
  });

  it("passes an empty object when a tool gets no argument", async () => {
    const echo = binding("echo", (args) => args);

    await expect(
      run("return [await echo(), await echo(null), await echo(0)]", {
        bindings: [echo],
      })
    ).resolves.toMatchObject({ value: [{}, null, 0] });
  });

  it("passes a large argument to a tool exactly once", async () => {
    const sizes: number[] = [];

    const save = binding("save", (args) => sizes.push(String(args).length));

    await expect(
      run("return await save('a'.repeat(2_000_000))", { bindings: [save] })
    ).resolves.toMatchObject({ success: true, value: 1 });

    expect(sizes).toStrictEqual([2_000_000]);
  });

  it.each([65_000, 66_000])(
    "passes an argument of %i characters to a tool exactly once",
    async (size) => {
      const sizes: number[] = [];

      const save = binding("save", (args) => sizes.push(String(args).length));

      await expect(
        run(`return await save('a'.repeat(${size}))`, { bindings: [save] })
      ).resolves.toMatchObject({ success: true, value: 1 });

      expect(sizes).toStrictEqual([size]);
    }
  );

  it("returns a tool result after the program cleared the temporary files", async () => {
    const started = Promise.withResolvers<null>();
    const cleared = Promise.withResolvers<null>();

    const load = binding("load", async () => {
      started.resolve(null);

      await cleared.promise;

      return 1;
    });

    const waitForStart = binding(
      "waitForStart",
      async () => await started.promise
    );

    const finish = binding("finish", () => {
      cleared.resolve(null);
    });

    await expect(
      run(
        `
          const { readdirSync, rmSync } = require("node:fs");
          const result = load("a".repeat(100_000));
          await waitForStart({});
          for (const file of readdirSync("/tmp")) rmSync("/tmp/" + file, { recursive: true });
          await finish({});
          return await result;
        `,
        { bindings: [finish, load, waitForStart] }
      )
    ).resolves.toMatchObject({ success: true, value: 1 });
  });

  it("calls a tool that has the name of a global", async () => {
    await expect(
      run("return await crypto({})", {
        bindings: [binding("crypto", () => 1)],
      })
    ).resolves.toMatchObject({ success: true, value: 1 });
  });

  it("keeps the tools a context was created with", async () => {
    const bindings = { load: binding("load", () => "first") };

    const context = await createAgentOsIsolateDriver().createContext({
      bindings,
    });

    bindings.load = binding("load", () => "second");

    try {
      await expect(
        context.execute("return await load({})")
      ).resolves.toMatchObject({ success: true, value: "first" });
    } finally {
      await context.dispose();
    }
  });

  it("survives a tool error that is not valid Unicode", async () => {
    const fail = binding("fail", (args) => {
      throw new Error(`unknown item ${String(args)}`);
    });

    await expect(
      run(String.raw`await fail("\ud800")`, { bindings: [fail] })
    ).resolves.toMatchObject({
      error: { message: "unknown item \uD800" },
      success: false,
    });
  });

  it("reports the error of a failed tool", async () => {
    const fail = binding("fail", () => {
      throw new Error("no stock");
    });

    const result = await run("return await fail({})", { bindings: [fail] });

    expect(result.success).toBeFalsy();
    expect(result.error?.message).toContain("no stock");
  });

  it.each([
    {
      message: "Symbol(b)",
      thrown: Object.assign(new Error("a"), { message: Symbol("b") }),
    },
    {
      message: "{}",
      thrown: { __proto__: null },
    },
    {
      message: '{"code":7,"message":"no row"}',
      thrown: { code: 7, message: "no row" },
    },
  ])("reports an unusual tool error: $message", async ({ message, thrown }) => {
    const fail = binding("fail", async () => {
      const { promise, reject } = Promise.withResolvers();

      reject(thrown);

      return await promise;
    });

    await expect(
      run("await fail({})", { bindings: [fail] })
    ).resolves.toMatchObject({ error: { message }, success: false });
  });

  it.each(["return (", "throw new Error('boom')"])(
    "reports broken code: %s",
    async (code) => {
      const result = await run(code);

      expect(result.success).toBeFalsy();
      expect(result.error?.message).toBeTruthy();
    }
  );

  it.each([
    { code: "throw { code: 7 }", message: '{"code":7}' },
    {
      code: "const a = Object.create(null); a.self = a; throw a",
      message: "{ self: [Circular] }",
    },
    {
      code: "throw Object.assign(new Error('a'), { message: { code: 7 }, name: 5 })",
      message: '{"code":7}',
    },
  ])("reports an unusual thrown value: $code", async ({ code, message }) => {
    await expect(run(code)).resolves.toMatchObject({
      error: { message },
      success: false,
    });
  });

  it("reports a value that cannot be serialized", async () => {
    await expect(run("return 1n")).resolves.toMatchObject({
      error: { name: "TypeError" },
      success: false,
    });
  });

  it.live(
    "lets a program catch a tool error later",
    Effect.fnUntraced(function* letsAProgramCatch() {
      const runPromise = yield* bindingRuntime;

      const fail = binding("fail", () => {
        throw new Error("no stock");
      });

      const wait = binding("wait", async () => {
        await runPromise(Effect.sleep("200 millis"));
      });

      expect(
        yield* Effect.promise(
          async () =>
            await run(
              "const stock = (async () => await fail({}))(); await wait({}); try { await stock } catch (error) { return error.message }",
              { bindings: [fail, wait] }
            )
        )
      ).toMatchObject({ success: true, value: "no stock" });
    })
  );

  it("logs an unhandled rejection", async () => {
    await expect(
      run(
        "Promise.reject(new Error('lost')); await new Promise((resolve) => setTimeout(resolve, 100)); return 1"
      )
    ).resolves.toMatchObject({
      logs: [
        expect.stringContaining("ERROR: Unhandled rejection: Error: lost"),
      ],
      value: 1,
    });
  });

  it("runs a command with a larger output limit", async () => {
    await expect(
      run(
        'return require("node:child_process").execFileSync("head", ["-c", "1100000", "/dev/zero"], { maxBuffer: 10 * 1024 * 1024 }).length'
      )
    ).resolves.toMatchObject({ value: 1_100_000 });
  });

  it("keeps the logs when the return value is too large", async () => {
    await expect(
      run("console.log('before'); return 'a'.repeat(9_000_000)")
    ).resolves.toMatchObject({
      error: { message: "Program result is too large (limit: 8 MB)" },
      logs: ["before"],
      success: false,
    });
  });

  describe("nested values", () => {
    const depth = Schema.Union([
      Schema.Int.check(Schema.isBetween({ maximum: 1002, minimum: 998 })),
      Schema.Int.check(Schema.isBetween({ maximum: 100_000, minimum: 1 })),
    ]);

    let context: IsolateContext;

    beforeAll(async () => {
      context = await createAgentOsIsolateDriver().createContext({
        bindings: {},
      });
    });

    afterAll(async () => {
      await context.dispose();
    });

    it.live.prop(
      "returns values up to 1000 levels deep and only values that the host can serialize",
      [depth],
      ([levels]) =>
        Effect.promise(async () => {
          const result = await context.execute(
            `let value = []; for (let i = 1; i < ${levels}; i++) value = [value]; return value`
          );

          return (
            JSON.stringify(result).length > 0 &&
            result.success === levels <= 1000
          );
        }),
      property
    );
  });

  it("captures console output", async () => {
    await expect(
      run("console.log('hello'); console.error('oops')")
    ).resolves.toMatchObject({ logs: ["hello", "ERROR: oops"] });
  });

  it("keeps every kind of output in order", async () => {
    const result = await run(`
      console.info("one\\ntwo", { a: 1 }, undefined, 1n);
      process.stdout.write("raw");
      console.warn("three");
      console.table([{ b: 2 }]);
      console.debug("");
      console.log(new RangeError("four"));
    `);

    expect(result.logs).toStrictEqual([
      'INFO: one\ntwo {"a":1} undefined 1',
      "raw",
      "WARN: three",
      '[{"b":2}]',
      "",
      expect.stringMatching(/^RangeError: four\n +at /u),
    ]);
  });

  it("logs an object that has no JSON or string form", async () => {
    await expect(
      run(
        "console.log({ id: 1n }, { toJSON() { throw 1 }, toString() { throw 2 } })"
      )
    ).resolves.toMatchObject({
      logs: [expect.stringMatching(/^\{"id":"1"\} \{ toJSON/u)],
      success: true,
    });
  });

  it("keeps the logs of a program that times out", async () => {
    await expect(
      run("console.log('before'); while (true) {}", {
        timeout: 1000,
        warm: true,
      })
    ).resolves.toMatchObject({
      error: { name: "TimeoutError" },
      logs: ["before"],
    });
  });

  it("cuts off logs after 1 MiB and still returns the value", async () => {
    const result = await run(
      "for (let i = 0; i < 120; i++) console.log('a'.repeat(9999)); return 1"
    );

    const size = result.logs?.join("").length;

    expect(result).toMatchObject({ success: true, value: 1 });
    expect(size).toBeGreaterThan(900_000);
    expect(size).toBeLessThan(1024 * 1024);
  });

  it("stops a program that uses too much memory", async () => {
    await expect(
      run("const all = []; while (true) all.push(new Array(1e5).fill({}))")
    ).resolves.toMatchObject({
      error: { name: "MemoryLimitError" },
      success: false,
    });
  });

  it("stops a program that calls itself forever", async () => {
    await expect(
      run("const again = () => again() + 1; again()")
    ).resolves.toMatchObject({
      error: { name: "RangeError" },
      success: false,
    });
  });

  it.each([
    {
      code: "const all = []; while (true) all.push(new Array(1e5).fill({}))",
      name: "MemoryLimitError",
      timeout: 10_000,
    },
    { code: "while (true) {}", name: "TimeoutError", timeout: 1000 },
  ])(
    "keeps every context usable after a $name",
    async ({ code, name, timeout }) => {
      const driver = createAgentOsIsolateDriver({ timeout });

      const [context, neighbor] = await Promise.all([
        driver.createContext({ bindings: {} }),
        driver.createContext({ bindings: {} }),
      ]);

      await expect(context.execute(code)).resolves.toMatchObject({
        error: { name },
      });

      await expect(
        Promise.all([context.execute("return 1"), neighbor.execute("return 2")])
      ).resolves.toMatchObject([{ value: 1 }, { value: 2 }]);

      await Promise.all([context.dispose(), neighbor.dispose()]);
    }
  );

  it("keeps programs apart that run at once in one context", async () => {
    const context = await createAgentOsIsolateDriver().createContext({
      bindings: { echo: binding("echo", (args) => args) },
    });

    await expect(
      Promise.all(
        [1, 2].map(
          async (id) =>
            await context.execute(
              `console.log(${id}); return await echo(${id})`
            )
        )
      )
    ).resolves.toMatchObject([
      { logs: ["1"], value: 1 },
      { logs: ["2"], value: 2 },
    ]);

    await context.dispose();
  });

  it("rejects a memory limit that would crash agentOS", async () => {
    await expect(
      createAgentOsIsolateDriver().createContext({
        bindings: {},
        memoryLimit: 15,
      })
    ).rejects.toThrow(RangeError);
  });

  it("accepts a timeout above five minutes", async () => {
    await expect(run("return 1", { timeout: 600_000 })).resolves.toMatchObject({
      value: 1,
    });
  });

  it("stops an endless loop at the timeout", async () => {
    await expect(
      run("while (true) {}", { timeout: 200 })
    ).resolves.toMatchObject({
      error: { name: "TimeoutError" },
      success: false,
    });
  });

  it("stops a program at the timeout when a tool takes too long", async () => {
    const wait = binding(
      "wait",
      async () => await Promise.withResolvers().promise
    );

    await expect(
      run("await wait({})", { bindings: [wait], timeout: 500 })
    ).resolves.toMatchObject({
      error: { name: "TimeoutError" },
      success: false,
    });
  });

  it("does not run a program when the signal is already aborted", async () => {
    const calls: unknown[] = [];

    await expect(
      run("await save(1)", {
        bindings: [binding("save", (args) => calls.push(args))],
        signal: AbortSignal.abort(),
      })
    ).resolves.toMatchObject({ error: { name: "AbortError" }, success: false });

    expect(calls).toStrictEqual([]);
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

  it("disposes while a forgotten tool call is still running", async () => {
    const wait = binding(
      "wait",
      async () => await Promise.withResolvers().promise
    );

    await expect(
      run("wait(); return await ready()", {
        bindings: [binding("ready", () => 1), wait],
      })
    ).resolves.toMatchObject({ success: true, value: 1 });
  });

  it("stops a running program on dispose", async () => {
    const started = Promise.withResolvers<null>();

    const wait = binding("wait", async () => {
      started.resolve(null);

      return await Promise.withResolvers().promise;
    });

    const context = await createAgentOsIsolateDriver().createContext({
      bindings: { wait },
    });

    const result = context.execute("await wait()");

    await started.promise;

    await Promise.all([context.dispose(), context.dispose()]);

    await expect(result).resolves.toMatchObject({
      error: { name: "DisposedError" },
      success: false,
    });
  });

  it("refuses to run after dispose", async () => {
    const context = await createAgentOsIsolateDriver().createContext({
      bindings: {},
    });

    await context.dispose();

    await expect(context.execute("return 1")).resolves.toMatchObject({
      error: { name: "DisposedError" },
      success: false,
    });
  });

  it("does not share files between contexts", async () => {
    const write =
      "require('node:fs').writeFileSync('/tmp/leak', 'a'); return require('node:fs').existsSync('/tmp/leak')";

    await expect(run(write)).resolves.toMatchObject({ value: true });

    await expect(
      run("return require('node:fs').existsSync('/tmp/leak')")
    ).resolves.toMatchObject({ value: false });
  });

  it("does not share globals between contexts", async () => {
    await run("globalThis.leak = 'a'; Object.prototype.leak = 'a'");

    await expect(run("return typeof leak")).resolves.toMatchObject({
      value: "undefined",
    });

    expect({}).not.toHaveProperty("leak");
  });

  it.each([
    String.raw`"\ud800"`,
    String.raw`{"\udfff":"\u0000\u2028"}`,
    '{"__proto__":{"a":1}}',
  ])(
    "keeps the JSON value %s intact between host and sandbox",
    async (text) => {
      const value = Schema.decodeSync(Schema.fromJsonString(Schema.Json))(text);

      const exchange = await openJsonExchange();

      await expect(exchange.send(value)).resolves.toStrictEqual(intact(value));

      await exchange.dispose();
    }
  );

  describe("generated JSON values", () => {
    let exchange: Awaited<ReturnType<typeof openJsonExchange>>;

    beforeAll(async () => {
      exchange = await openJsonExchange();
    });

    afterAll(async () => {
      await exchange.dispose();
    });

    it.live.prop(
      "stay intact between host and sandbox",
      [jsonValue],
      ([value]) =>
        Effect.promise(async () =>
          Equal.equals(await exchange.send(value), intact(value))
        ),
      property
    );
  });
});

describe("heavy tool calls", () => {
  it("runs a thousand tool calls at once", async () => {
    const echo = binding("echo", (args) => args);

    await expect(
      run(
        "const all = await Promise.all(Array.from({ length: 1000 }, (_, i) => echo(i))); return all.every((value, i) => value === i) && all.length",
        { bindings: [echo] }
      )
    ).resolves.toMatchObject({ success: true, value: 1000 });
  });

  it.each([
    {
      name: "result",
      respond: () => '"'.repeat(5_000_000),
    },
    {
      name: "error",
      respond: () => {
        throw new Error("ä".repeat(9_000_000));
      },
    },
  ])(
    "rejects a tool $name that would break every running VM",
    async ({ respond }) => {
      const neighbor = await createAgentOsIsolateDriver().createContext({
        bindings: {},
      });

      await expect(
        run("await load({})", { bindings: [binding("load", respond)] })
      ).resolves.toMatchObject({
        error: { message: "Tool result is too large (limit: 16 MB)" },
        success: false,
      });

      await expect(neighbor.execute("return 1")).resolves.toMatchObject({
        value: 1,
      });

      await neighbor.dispose();
    }
  );
});
