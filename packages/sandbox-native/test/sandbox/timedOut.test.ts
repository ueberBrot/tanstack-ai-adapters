import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "@effect/vitest";
import type { SandboxHandle } from "@tanstack/ai-sandbox";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { seatbeltSandbox } from "../../src/Seatbelt.ts";
import { isRunning, leaveTheGroup, onHost } from "../seatbelt.test-utils.ts";

const pidFile = Effect.runSync(
  Config.String("LEFT_GROUP_PID_FILE").pipe(Config.withDefault(""))
);

describe.skipIf(pidFile === "")(
  "a test that runs past its time limit, started by orphan.test.ts",
  () => {
    let box: SandboxHandle;
    let pid = 0;

    beforeAll(async () => {
      box = await seatbeltSandbox().create({});
    });

    beforeEach(async () => {
      pid = await leaveTheGroup(box, "exec sleep 300");

      await onHost(
        Effect.gen(function* writePid() {
          const fs = yield* FileSystem.FileSystem;

          yield* fs.writeFileString(pidFile, String(pid));
        })
      );
    });

    afterAll(async () => {
      await box.destroy();
    });

    it("runs past its time limit while the process that left its group runs", async () => {
      expect(isRunning(pid)).toBeTruthy();

      await Effect.runPromise(Effect.never);
    });
  }
);
