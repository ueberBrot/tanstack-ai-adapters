import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeStdio from "@effect/platform-node/NodeStdio";
import type { IsolateDriver, ToolBinding } from "@tanstack/ai-code-mode";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { pipe } from "effect/Function";
import * as Num from "effect/Number";
import type * as PlatformError from "effect/PlatformError";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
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

const listProcesses: (
  pid: string
) => Effect.Effect<
  readonly string[],
  PlatformError.PlatformError,
  FileSystem.FileSystem
> = Effect.fnUntraced(function* listChildren(pid) {
  const fs = yield* FileSystem.FileSystem;
  const threads = yield* fs.readDirectory(`/proc/${pid}/task`);

  const children = yield* pipe(
    threads,
    Effect.forEach((thread) =>
      fs.readFileString(`/proc/${pid}/task/${thread}/children`)
    )
  );

  const descendants = yield* pipe(
    children.flatMap((text) => text.split(" ")).filter((child) => child !== ""),
    Effect.forEach(listProcesses)
  );

  return [pid, ...descendants.flat()];
});

const pssOf = (rollup: string) =>
  Number(/^Pss: +(?<size>\d+)/mu.exec(rollup)?.groups?.["size"]);

const readMemory = Effect.gen(function* sumMemory() {
  const fs = yield* FileSystem.FileSystem;

  const kilobytes = yield* pipe(
    yield* listProcesses("self"),
    Effect.forEach((pid) =>
      fs.readFileString(`/proc/${pid}/smaps_rollup`).pipe(Effect.map(pssOf))
    )
  );

  return Num.sumAll(kilobytes) / 1024;
}).pipe(Effect.provide(NodeFileSystem.layer));

const isDriverName = (name: string): name is DriverName =>
  Record.keys(drivers).some((known) => known === name);

const millisecondsOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.timed,
    Effect.map(([duration]) => Duration.toMillis(duration))
  );

const small = { code: "return 1", value: 1 };

const ping = binding("ping", async () => await Promise.resolve(1));

const wait = binding("wait", async () => {
  await Effect.runPromise(Effect.sleep("50 millis"));
});

const withCommonTools = (tools: readonly ToolBinding[]) =>
  Record.fromIterableBy([ping, wait, ...tools], ({ name }) => name);

const runIn = (driver: IsolateDriver) =>
  Effect.fnUntraced(function* runProgram(
    { code, value }: { readonly code: string; readonly value: number },
    tools: readonly ToolBinding[] = []
  ) {
    const context = yield* Effect.promise(
      async () =>
        await driver.createContext({
          bindings: withCommonTools(tools),
        })
    );

    const result = yield* Effect.promise(
      async () => await context.execute(code)
    );

    yield* Effect.promise(async () => {
      await context.dispose();
    });

    if (result.value !== value) {
      yield* Effect.die(new Error(`Wrong result: ${JSON.stringify(result)}`));
    }
  });

const programCount = 20;

const memoryWhileWaiting = Effect.fnUntraced(function* measureWaiting(
  run: ReturnType<typeof runIn>
) {
  const waiting = yield* Ref.make(0);
  const measured = yield* Deferred.make<number, PlatformError.PlatformError>();

  const enter = Effect.gen(function* waitForAll() {
    if ((yield* Ref.updateAndGet(waiting, Num.increment)) === programCount) {
      yield* Deferred.complete(measured, readMemory);
    }

    yield* Deferred.await(measured);

    return 1;
  });

  const gate = binding("gate", async () => await Effect.runPromise(enter));

  yield* Effect.replicateEffect(
    run({ code: "return await gate({})", value: 1 }, [gate]),
    programCount,
    { concurrency: "unbounded", discard: true }
  );

  return yield* Deferred.await(measured);
});

const measure = Effect.fnUntraced(function* measure(
  name: DriverName,
  memoryBefore: number
) {
  const [loaded, { driver }] = yield* Effect.timed(
    Effect.acquireRelease(Effect.promise(drivers[name]), ({ release }) =>
      release.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("releasing the driver failed", cause)
        )
      )
    )
  );

  const run = runIn(driver);
  const first = yield* millisecondsOf(run(small));

  yield* Effect.replicateEffect(run(small), 10, { discard: true });

  const samples = yield* pipe(
    programs,
    Effect.forEach((program) =>
      Effect.replicateEffect(millisecondsOf(run(program)), program.runs).pipe(
        Effect.map((times) => [program.name, times] as const)
      )
    )
  );

  const together = yield* millisecondsOf(
    Effect.replicateEffect(run(small), programCount, {
      concurrency: "unbounded",
      discard: true,
    })
  );

  const memory = yield* memoryWhileWaiting(run);

  return Record.fromEntries([
    [
      "First program, with loading the driver",
      [Duration.toMillis(loaded) + first],
    ],
    ...samples,
    ["20 small programs at once", [together]],
    ["Memory with 20 running programs", [memory - memoryBefore]],
  ]);
});

const benchmark = Effect.gen(function* measureDriver() {
  const stdio = yield* Stdio.Stdio;
  const [name = ""] = yield* stdio.args;

  if (!isDriverName(name)) {
    return yield* Effect.die(new Error(`Unknown driver: ${name}`));
  }

  const memoryBefore = yield* readMemory;

  const results = yield* Effect.scoped(measure(name, memoryBefore));

  return yield* Stream.run(
    Stream.make(`${JSON.stringify(results)}\n`),
    stdio.stdout({ endOnDone: true })
  );
});

await Effect.runPromise(benchmark.pipe(Effect.provide(NodeStdio.layer)));
