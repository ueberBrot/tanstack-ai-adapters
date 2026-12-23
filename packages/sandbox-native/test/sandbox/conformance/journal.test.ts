import { runJournalConformance } from "@tanstack/ai-sandbox/testkit";
import { describe, expect, it } from "vite-plus/test";

import {
  conformanceOptions,
  conformanceProvider,
} from "./conformance.test-utils.ts";

describe("@tanstack/ai-sandbox testkit conformance of a journal", () => {
  it("declares what the conformance suites rely on: killable processes, writable stdin, no ports, snapshots or fork", () => {
    expect(conformanceProvider().capabilities()).toStrictEqual({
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
  });

  runJournalConformance(conformanceOptions);
});
