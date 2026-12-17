import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { hostWithCommands } from "./sandbox.test-utils.ts";

const bunInstalled = await Effect.runPromise(
  ChildProcessSpawner.ChildProcessSpawner.pipe(
    Effect.flatMap((spawner) =>
      spawner.exitCode(ChildProcess.make("bun", ["--version"]))
    ),
    Effect.isSuccess,
    Effect.provide(hostWithCommands)
  )
);

export const runtimes = [
  { command: process.execPath, name: "Node.js" },
  ...(bunInstalled ? [{ command: "bun", name: "Bun" }] : []),
];
