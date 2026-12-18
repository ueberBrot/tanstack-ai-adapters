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

import { isLinux, nativeSandbox } from "../../platform.test-utils.ts";
import { isRunning, leaveTheGroup, onHost } from "../../sandbox.test-utils.ts";

const pidFile = Effect.runSync(
  Config.String("LEFT_GROUP_PID_FILE").pipe(Config.withDefault(""))
);

describe.skipIf(pidFile === "")(
  "a test that runs past its time limit, started by orphan.test.ts",
  () => {
    let box: SandboxHandle;
    let pids: readonly number[] = [];

    beforeAll(async () => {
      box = await nativeSandbox().create({});
    });

    beforeEach(async () => {
      pids = await leaveTheGroup(box, "exec sleep 300");

      await onHost(
        Effect.gen(function* writePid() {
          const fs = yield* FileSystem.FileSystem;

          yield* fs.writeFileString(pidFile, pids.join(" "));
        })
      );
    });

    afterAll(async () => {
      await box.destroy();
    });

    it("runs past its time limit while the process that left its group runs, which on Linux ended with its command", async () => {
      expect(pids.filter(isRunning)).toHaveLength(isLinux ? 0 : 1);

      await Effect.runPromise(Effect.never);
    });
  }
);
