import { describe, expect, it } from "@effect/vitest";
import type { SandboxHandle } from "@tanstack/ai-sandbox";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { isSupported, nativeSandbox } from "../../platform.test-utils.ts";
import { hostWithPlatform } from "../../sandbox.test-utils.ts";

const leftover =
  '(trap "" TERM; while :; do echo x >> beats; sleep 0.02; done) >/dev/null 2>&1 & sleep 0.1';

const beatsAfter = Effect.fnUntraced(function* beatsAfter(
  box: SandboxHandle,
  run: (command: string) => Promise<number>
) {
  yield* Effect.promise(async () => {
    await run(leftover);
  });

  const first = yield* Effect.promise(async () => await box.fs.read("beats"));

  yield* Effect.sleep("150 millis");

  return {
    later: yield* Effect.promise(async () => await box.fs.read("beats")),
    first,
  };
});

const blockThisProcess = (milliseconds: number) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
};

describe.skipIf(!isSupported)("the end of a command", () => {
  it.live.each([
    {
      call: "exec()",
      runIn: (box: SandboxHandle) => async (command: string) => {
        const { exitCode } = await box.process.exec(command);

        return exitCode;
      },
    },
    {
      call: "wait() of spawn()",
      runIn: (box: SandboxHandle) => async (command: string) => {
        const { wait } = await box.process.spawn(command);

        return await wait();
      },
    },
  ])(
    "comes only after $call stopped the processes that the command left behind, also one that ignores SIGTERM",
    Effect.fnUntraced(function* comesOnlyAfterStopped({ runIn }) {
      const box = yield* Effect.promise(
        async () => await nativeSandbox().create({})
      );

      try {
        const { first, later } = yield* beatsAfter(box, runIn(box));

        expect(first).not.toBe("");

        expect(later).toBe(first);
      } finally {
        yield* Effect.promise(async () => {
          await box.destroy();
        });
      }
    })
  );

  it.live(
    "comes only after its processes stopped when destroy() follows spawn() at once",
    Effect.fnUntraced(function* comesOnlyAfterIts() {
      const fs = yield* FileSystem.FileSystem;

      const dir = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "seatbelt-end-" })
      );

      const read = fs.readFileString(`${dir}/beats`);

      const box = yield* Effect.acquireRelease(
        Effect.promise(async () => await nativeSandbox({ dir }).create({})),
        (made) =>
          Effect.promise(async () => {
            await made.destroy();
          })
      );

      yield* Effect.promise(async () => {
        const { wait } = await box.process.spawn(`${leftover}; sleep 60`);

        blockThisProcess(300);

        void box.destroy();

        await wait();
      });

      const first = yield* read;

      yield* Effect.sleep("150 millis");

      const later = yield* read;

      expect(first).not.toBe("");

      expect(later).toBe(first);
    }, Effect.provide(hostWithPlatform))
  );
});
