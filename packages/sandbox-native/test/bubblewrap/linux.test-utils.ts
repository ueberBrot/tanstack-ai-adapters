import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { bubblewrapSandbox } from "../../src/Bubblewrap.ts";
import type { BubblewrapSandboxOptions } from "../../src/Bubblewrap.ts";
import { hostWithCommands, untilTestEnds } from "../sandbox.test-utils.ts";

export const sh = async (script: string, args: readonly string[] = []) =>
  await Effect.runPromise(
    ChildProcessSpawner.ChildProcessSpawner.pipe(
      Effect.flatMap((spawner) =>
        spawner.string(
          ChildProcess.make("/bin/sh", ["-c", script, "sh", ...args]),
          { includeStderr: true }
        )
      ),
      Effect.provide(hostWithCommands)
    )
  );

export const makeVisibleFolder = FileSystem.FileSystem.pipe(
  Effect.flatMap((fs) =>
    fs.makeTempDirectoryScoped({
      directory: "/var/tmp",
      prefix: "bubblewrap-",
    })
  )
);

export const visibleFolder = async () => await untilTestEnds(makeVisibleFolder);

export const sandboxOf = async (options: BubblewrapSandboxOptions = {}) =>
  await untilTestEnds(
    Effect.acquireRelease(
      Effect.promise(async () => await bubblewrapSandbox(options).create({})),
      (box) =>
        Effect.promise(async () => {
          await box.destroy();
        })
    )
  );
