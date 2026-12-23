import {
  runJournalConformance,
  runReaperConformance,
  runTakeoverConformance,
} from "@tanstack/ai-sandbox/testkit";
import { describe, expect, it } from "vite-plus/test";

import {
  isLinux,
  isSupported,
  native,
  nativeSandbox,
} from "../platform.test-utils.ts";
import type { NativeSandboxOptions } from "../platform.test-utils.ts";

const unsupported = isSupported
  ? {}
  : { unsupported: { reason: "no native sandbox on this system" } };

const writesToTmpLikeTheSuites: NativeSandboxOptions = {
  filesystem: { allowWrite: ["/tmp"] },
};

const createHandle = async () => {
  const handle = await nativeSandbox(writesToTmpLikeTheSuites).create({});

  return { dispose: handle.destroy, handle };
};

describe.concurrent("@tanstack/ai-sandbox testkit conformance", () => {
  it.skipIf(!isSupported)(
    "declares what the conformance suites rely on: killable processes, writable stdin, no ports, snapshots or fork",
    async () => {
      const provider = nativeSandbox(writesToTmpLikeTheSuites);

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

  runJournalConformance({ createHandle, name: native.name, ...unsupported });

  runTakeoverConformance({ createHandle, name: native.name, ...unsupported });

  runReaperConformance({
    createHandle,
    ...(!isLinux && {
      mtimeListUnsupported: {
        reason:
          "the reaper lists ages with GNU stat -c, which macOS stat lacks",
      },
    }),
    name: native.name,
    ...unsupported,
  });
});
