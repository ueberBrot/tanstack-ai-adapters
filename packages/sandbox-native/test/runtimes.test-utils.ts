import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { hostWithCommands } from "./sandbox.test-utils.ts";

const bunPath = await Effect.runPromise(
  ChildProcessSpawner.ChildProcessSpawner.pipe(
    Effect.flatMap((spawner) =>
      spawner.string(
        ChildProcess.make("bun", [
          "-e",
          "process.stdout.write(process.execPath)",
        ])
      )
    ),
    Effect.option,
    Effect.provide(hostWithCommands)
  )
);

export const runtimes = [
  { command: process.execPath, name: "Node.js" },
  ...Option.match(bunPath, {
    onNone: () => [],
    onSome: (command) => [{ command, name: "Bun" }],
  }),
];
