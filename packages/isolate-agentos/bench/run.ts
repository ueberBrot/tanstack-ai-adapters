import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Arr from "effect/Array";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import { pipe } from "effect/Function";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { DriverName } from "./drivers.ts";

interface Setup {
  readonly driver: DriverName;
  readonly execArgv?: readonly string[];
  readonly name: string;
  readonly runtime: "bun" | "node";
}

const rounds = 9;

const setups: readonly Setup[] = [
  { driver: "agentos", name: "agentOS", runtime: "node" },
  { driver: "quickjs", name: "QuickJS", runtime: "node" },
  {
    driver: "node",
    execArgv: ["--no-node-snapshot"],
    name: "Node",
    runtime: "node",
  },
  { driver: "agentos", name: "agentOS on Bun", runtime: "bun" },
  { driver: "quickjsBun", name: "QuickJS Bun", runtime: "bun" },
];

const median = (values: readonly number[]) =>
  Arr.sort(values, Order.Number)[Math.floor(values.length / 2)] ?? Number.NaN;

const format = (value: number) => value.toFixed(value < 10 ? 1 : 0);

const decodeResult = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Record(Schema.String, Schema.Array(Schema.Number))
  )
);

const runWorker = Effect.fnUntraced(function* runInProcess({
  driver,
  execArgv = [],
  name,
  runtime,
}: Setup) {
  const path = yield* Path.Path;

  const program = yield* path.fromFileUrl(
    new URL("worker.ts", import.meta.url)
  );

  const worker = yield* ChildProcess.make(
    runtime,
    [...execArgv, program, driver],
    {
      env: { AGENTOS_LOG_LEVEL: "off" },
      extendEnv: true,
      stderr: "inherit",
    }
  );

  const output = yield* Stream.mkString(Stream.decodeText(worker.stdout));
  const result = output.trimEnd().split("\n").at(-1) ?? "";
  const exitCode = yield* worker.exitCode;

  if (exitCode !== 0 || result === "") {
    return yield* Effect.die(
      new Error(`${name} stopped without a result, exit code ${exitCode}`)
    );
  }

  const medians = pipe(yield* decodeResult(result), Record.map(median));

  return { medians, name };
}, Effect.scoped);

const benchmark = Effect.gen(function* measureEverySetup() {
  const measured = yield* pipe(
    Arr.range(0, rounds - 1).flatMap((round) => Arr.rotate(setups, -round)),
    Effect.forEach((setup) =>
      runWorker(setup).pipe(Effect.timeout("120 seconds"))
    )
  );

  const cellOf = (row: string, { name }: Setup) => {
    const values = Arr.getSomes(
      measured
        .filter((run) => run.name === name)
        .map(({ medians }) => Record.get(medians, row))
    );

    const unit = row.startsWith("Memory") ? "MB" : "ms";

    return `${format(median(values))} ${unit} (${format(Math.min(...values))} to ${format(Math.max(...values))})`;
  };

  const names = Arr.head(measured).pipe(
    Option.map(({ medians }) => Record.keys(medians)),
    Option.getOrElse(() => [])
  );

  const header = ["", ...setups.map(({ name }) => name)];

  yield* Console.log(
    [
      header,
      header.map(() => "---"),
      ...names.map((row) => [
        row,
        ...setups.map((setup) => cellOf(row, setup)),
      ]),
    ]
      .map((cells) => `| ${cells.join(" | ")} |`)
      .join("\n")
  );
});

await Effect.runPromise(benchmark.pipe(Effect.provide(NodeServices.layer)));
