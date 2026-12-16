import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";

import { fileOf, hostWithCommands } from "./sandbox.test-utils.ts";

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

export const outputOf = async (
  command: string,
  name: string,
  timeout: Duration.Input,
  env: Readonly<Record<string, string>> = {}
) =>
  await Effect.runPromise(
    Effect.gen(function* runHost() {
      const fixture = fileOf(new URL(`fixtures/${name}`, import.meta.url));

      const host = yield* ChildProcess.make(command, [fixture], {
        extendEnv: true,
        stderr: "inherit",
        env,
      });

      const [output, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(host.stdout)), host.exitCode],
        { concurrency: "unbounded" }
      );

      if (exitCode !== 0) {
        return yield* Effect.die(
          new Error(`${command} exited with code ${exitCode}`)
        );
      }

      return output;
    }).pipe(
      Effect.scoped,
      Effect.timeout(timeout),
      Effect.provide(hostWithCommands)
    )
  );
