import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Stream from "effect/Stream";
import { z } from "zod";

import type { DriverName } from "./drivers.ts";

interface Setup {
  driver: DriverName;
  execArgv?: string[];
  name: string;
  runtime: "bun" | "node";
}

const rounds = 9;

const setups = (
  [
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
  ] satisfies Setup[]
).map((setup: Setup) => ({ ...setup, results: new Map<string, number[]>() }));

const median = (values: number[]) =>
  values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)] ?? Number.NaN;

const format = (value: number) => value.toFixed(value < 10 ? 1 : 0);

const resultSchema = z.record(z.string(), z.array(z.number()));

const workerPath = Effect.runSync(
  Path.Path.pipe(
    Effect.flatMap((path) =>
      path.fromFileUrl(new URL("worker.ts", import.meta.url))
    ),
    Effect.provide(NodePath.layer)
  )
);

const runWorker = async ({ driver, execArgv = [], name, runtime }: Setup) =>
  await Effect.runPromise(
    Effect.gen(function* collectResult() {
      const worker = yield* ChildProcess.make(
        runtime,
        [...execArgv, workerPath, driver],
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

      return resultSchema.parse(JSON.parse(result));
    }).pipe(
      Effect.scoped,
      Effect.timeout("120 seconds"),
      Effect.provide(NodeServices.layer)
    )
  );

const measure = async ([setup, ...rest]: typeof setups): Promise<void> => {
  if (!setup) {
    return;
  }

  const measured = await runWorker(setup);

  for (const [name, values] of Object.entries(measured)) {
    setup.results.set(name, [
      ...(setup.results.get(name) ?? []),
      median(values),
    ]);
  }

  await measure(rest);
};

await measure(
  Array.from({ length: rounds }, (_, round) => {
    const first = round % setups.length;

    return [...setups.slice(first), ...setups.slice(0, first)];
  }).flat()
);

const rows = [...(setups[0]?.results.keys() ?? [])].map((name) => [
  name,
  ...setups.map(({ results }) => {
    const values = results.get(name) ?? [];
    const unit = name.startsWith("Memory") ? "MB" : "ms";

    return `${format(median(values))} ${unit} (${format(Math.min(...values))} to ${format(Math.max(...values))})`;
  }),
]);

const header = ["", ...setups.map(({ name }) => name)];

console.log(
  [header, header.map(() => "---"), ...rows]
    .map((cells) => `| ${cells.join(" | ")} |`)
    .join("\n")
);
