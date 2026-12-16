import { describe, expect, it } from "@effect/vitest";
import type { SandboxHandle } from "@tanstack/ai-sandbox";
import * as Effect from "effect/Effect";

import { seatbeltSandbox } from "../../src/Seatbelt.ts";

const onMacos = process.platform === "darwin";

const leftover =
  '(trap "" TERM; while :; do echo x >> beats; sleep 0.02; done) >/dev/null 2>&1 & sleep 0.1';

const beatsAfter = async (
  box: SandboxHandle,
  run: (command: string) => Promise<number>
) => {
  await run(leftover);

  const first = await box.fs.read("beats");

  await Effect.runPromise(Effect.sleep("150 millis"));

  return { later: await box.fs.read("beats"), first };
};

describe.skipIf(!onMacos)("the end of a command", () => {
  it.each([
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
    async ({ runIn }) => {
      const box = await seatbeltSandbox().create({});

      try {
        const { first, later } = await beatsAfter(box, runIn(box));

        expect(first).not.toBe("");

        expect(later).toBe(first);
      } finally {
        await box.destroy();
      }
    }
  );
});
