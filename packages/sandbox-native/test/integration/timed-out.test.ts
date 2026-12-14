import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import type { SandboxHandle } from "@tanstack/ai-sandbox";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { seatbeltSandbox } from "../../src/seatbelt.ts";
import { isRunning, leaveTheGroup, onHost } from "./seatbelt.test-utils.ts";

const pidFile = Effect.runSync(
  Config.String("LEFT_GROUP_PID_FILE").pipe(Config.withDefault(""))
);

describe.skipIf(pidFile === "")(
  "a test that runs past its time limit, started by orphan.test.ts",
  () => {
    let box: SandboxHandle;

    beforeAll(async () => {
      box = await seatbeltSandbox().create({});
    });

    afterAll(async () => {
      await box.destroy();
    });

    it("starts a process that leaves its group", async () => {
      await box.process.exec(
        leaveTheGroup("echo $$ > left.pid; exec sleep 300")
      );

      await expect.poll(async () => await box.fs.read("left.pid")).not.toBe("");

      const pid = Number(await box.fs.read("left.pid"));

      await onHost(
        Effect.gen(function* writePid() {
          const fs = yield* FileSystem.FileSystem;

          yield* fs.writeFileString(pidFile, String(pid));
        })
      );

      try {
        await Effect.runPromise(Effect.never);
      } finally {
        if (isRunning(pid)) {
          process.kill(pid, "SIGKILL");
        }
      }
    });
  }
);
