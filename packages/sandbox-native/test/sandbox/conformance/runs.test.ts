import {
  runReaperConformance,
  runTakeoverConformance,
} from "@tanstack/ai-sandbox/testkit";
import { describe, expect, it } from "vite-plus/test";

import { isLinux, isSupported } from "../../platform.test-utils.ts";
import {
  conformanceOptions,
  conformanceProvider,
} from "./conformance.test-utils.ts";

describe("@tanstack/ai-sandbox testkit conformance of runs", () => {
  it.skipIf(!isSupported)(
    "gives a sandbox the capabilities that its provider declares",
    async () => {
      const provider = conformanceProvider();

      const handle = await provider.create({});

      await handle.destroy();

      expect(handle.capabilities).toStrictEqual(provider.capabilities());
    }
  );

  runTakeoverConformance(conformanceOptions);

  runReaperConformance({
    ...conformanceOptions,
    ...(!isLinux && {
      mtimeListUnsupported: {
        reason:
          "the reaper lists ages with GNU stat -c, which macOS stat lacks",
      },
    }),
  });
});
