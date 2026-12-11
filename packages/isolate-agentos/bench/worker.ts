import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeStdio from "@effect/platform-node/NodeStdio";
import type { ToolBinding } from "@tanstack/ai-code-mode";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import type * as PlatformError from "effect/PlatformError";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import { drivers } from "./drivers.ts";
import type { DriverName } from "./drivers.ts";

const sumRecords = `
  const records = Array.from({ length: 50_000 }, (_, id) => ({ group: id % 7, id, value: (id * 7919) % 1000 }));
  const sorted = JSON.parse(JSON.stringify(records)).sort((a, b) => a.value - b.value || a.id - b.id);
  const totals = {};
  for (const { group, value } of sorted) totals[group] = (totals[group] ?? 0) + value;
  return Object.values(totals).reduce((a, b) => a + b, 0);
`;

const programs = [
  { code: "return 1", name: "Small program", runs: 30, value: 1 },
  {
    code: "return await ping({})",
    name: "1 tool call",
    runs: 30,
    value: 1,
  },
  {
    code: "let sum = 0; for (let i = 0; i < 20; i++) sum += await ping({}); return sum",
    name: "20 tool calls, one after another",
    runs: 10,
    value: 20,
  },
  {
    code: "const all = await Promise.all(Array.from({ length: 20 }, () => wait({}))); return all.length",
    name: "20 tool calls at once, 50 ms each",
    runs: 5,
    value: 20,
  },
  {
    code: "const fib = (n) => (n < 2 ? n : fib(n - 1) + fib(n - 2)); return fib(30)",
    name: "Compute fib(30)",
    runs: 5,
    value: 832_040,
  },
  {
    code: sumRecords,
    name: "Sort and sum 50,000 records",
    runs: 5,
    value: 24_975_000,
  },
];

const binding = (name: string, execute: ToolBinding["execute"]) => ({
  description: "",
  inputSchema: { properties: {}, type: "object" },
  execute,
  name,
});

const listProcesses = (
  pid: string
): Effect.Effect<
  string[],
  PlatformError.PlatformError,
  FileSystem.FileSystem
> =>
  Effect.gen(function* listChildren() {
    const fs = yield* FileSystem.FileSystem;
    const threads = yield* fs.readDirectory(`/proc/${pid}/task`);

    const children = yield* Effect.all(
      threads.map((thread) =>
        fs.readFileString(`/proc/${pid}/task/${thread}/children`)
      )
    );

    const descendants = yield* Effect.all(
      children
        .flatMap((text) => text.split(" "))
        .filter((child) => child !== "")
        .map(listProcesses)
    );

    return [pid, ...descendants.flat()];
  });

const readMemory = async () =>
  await Effect.runPromise(
    Effect.gen(function* sumMemory() {
      const fs = yield* FileSystem.FileSystem;
      const pids = yield* listProcesses("self");

      const kilobytes = yield* Effect.all(
        pids.map((pid) =>
          fs
            .readFileString(`/proc/${pid}/smaps_rollup`)
            .pipe(
              Effect.map((text) =>
                Number(/^Pss: +(?<size>\d+)/mu.exec(text)?.groups?.["size"])
              )
            )
        )
      );

      return kilobytes.reduce((sum, size) => sum + size, 0) / 1024;
    }).pipe(Effect.provide(NodeFileSystem.layer))
  );

const isDriverName = (name: string): name is DriverName =>
  Object.hasOwn(drivers, name);

const stdio = Effect.runSync(Stdio.Stdio.pipe(Effect.provide(NodeStdio.layer)));

const [driverName = ""] = Effect.runSync(stdio.args);

if (!isDriverName(driverName)) {
  throw new Error(`Unknown driver: ${driverName}`);
}

const memoryBefore = await readMemory();

const start = performance.now();

const driver = await drivers[driverName]();

const run = async (
  { code, value }: { code: string; value: number },
  tools: ToolBinding[] = []
) => {
  const begin = performance.now();

  const context = await driver.createContext({
    bindings: Object.fromEntries(
      [
        binding("ping", async () => await Promise.resolve(1)),
        binding("wait", async () => {
          await Effect.runPromise(Effect.sleep("50 millis"));
        }),
        ...tools,
      ].map((tool) => [tool.name, tool])
    ),
  });

  const result = await context.execute(code);

  await context.dispose();

  if (result.value !== value) {
    throw new Error(`Wrong result: ${JSON.stringify(result)}`);
  }

  return performance.now() - begin;
};

const repeat = async (
  runs: number,
  program: { code: string; value: number }
): Promise<number[]> =>
  runs === 0 ? [] : [await run(program), ...(await repeat(runs - 1, program))];

const measure = async ([program, ...rest]: typeof programs): Promise<
  [string, number[]][]
> =>
  program
    ? [
        [program.name, await repeat(program.runs, program)],
        ...(await measure(rest)),
      ]
    : [];

const small = { code: "return 1", value: 1 };

await run(small);

const firstProgram = performance.now() - start;

await repeat(10, small);

const samples = new Map([
  ["First program, with loading the driver", [firstProgram]],
  ...(await measure(programs)),
]);

const programCount = 20;
const begin = performance.now();

await Promise.all(
  Array.from({ length: programCount }, async () => await run(small))
);

samples.set("20 small programs at once", [performance.now() - begin]);

const allWaiting = Promise.withResolvers<null>();
let waiting = 0;

await Promise.all(
  Array.from(
    { length: programCount },
    async () =>
      await run({ code: "return await gate({})", value: 1 }, [
        binding("gate", async () => {
          waiting += 1;

          if (waiting === programCount) {
            samples.set("Memory with 20 running programs", [
              (await readMemory()) - memoryBefore,
            ]);

            allWaiting.resolve(null);
          }

          await allWaiting.promise;

          return 1;
        }),
      ])
  )
);

await Effect.runPromise(
  Stream.run(
    Stream.make(`${JSON.stringify(Object.fromEntries(samples))}\n`),
    stdio.stdout({ endOnDone: true })
  )
);

process.exit();
