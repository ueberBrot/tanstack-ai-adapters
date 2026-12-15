import {
  runJournalConformance,
  runReaperConformance,
  runTakeoverConformance,
} from "@tanstack/ai-sandbox/testkit";
import { describe, expect, it } from "vite-plus/test";

import { seatbeltSandbox } from "../../src/Seatbelt.ts";
import type { SeatbeltSandboxOptions } from "../../src/Seatbelt.ts";

const onMacos = process.platform === "darwin";

const unsupported = onMacos
  ? {}
  : { unsupported: { reason: "Seatbelt runs only on macOS" } };

const writesToTmpLikeTheSuites: SeatbeltSandboxOptions = {
  filesystem: { allowWrite: ["/tmp"] },
};

const createHandle = async () => {
  const handle = await seatbeltSandbox(writesToTmpLikeTheSuites).create({});

  return { dispose: handle.destroy, handle };
};

describe("@tanstack/ai-sandbox testkit conformance", () => {
  it.skipIf(!onMacos)(
    "declares what the conformance suites rely on: killable processes, writable stdin, no ports, snapshots or fork",
    async () => {
      const provider = seatbeltSandbox(writesToTmpLikeTheSuites);

      const handle = await provider.create({});

      await handle.destroy();

      expect(handle.capabilities).toStrictEqual(provider.capabilities());

      expect(provider.capabilities()).toStrictEqual({
        backgroundProcesses: true,
        durableFilesystem: false,
        env: true,
        exec: true,
        fork: false,
        fs: true,
        killableProcesses: true,
        networkPolicy: true,
        ports: false,
        snapshots: false,
        writableStdin: true,
      });
    }
  );

  runJournalConformance({ createHandle, name: "seatbelt", ...unsupported });

  runTakeoverConformance({ createHandle, name: "seatbelt", ...unsupported });

  runReaperConformance({
    createHandle,
    mtimeListUnsupported: {
      reason: "the reaper lists ages with GNU stat -c, which macOS stat lacks",
    },
    name: "seatbelt",
    ...unsupported,
  });
});
