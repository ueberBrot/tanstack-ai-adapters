import { fork } from "node:child_process";
import { once } from "node:events";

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

const messageSchema = z.tuple(
  [z.record(z.string(), z.array(z.number()))],
  z.unknown()
);

const runWorker = async ({ driver, execArgv = [], name, runtime }: Setup) => {
  const worker = fork(new URL("worker.ts", import.meta.url), [driver], {
    execArgv,
    env: { ...process.env, AGENTOS_LOG_LEVEL: "off" },
    execPath: runtime,
    timeout: 120_000,
  });

  const exit = once(worker, "exit");

  const message = await Promise.race([
    once(worker, "message").then((event) => messageSchema.parse(event)),
    once(worker, "disconnect").then(() => {
      throw new Error(`${name} stopped without a result`);
    }),
  ]);

  await exit;

  return message[0];
};

const measure = async ([setup, ...rest]: typeof setups): Promise<void> => {
  if (!setup) {
    return;
  }

  for (const [name, values] of Object.entries(await runWorker(setup))) {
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
