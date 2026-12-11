import type { ExecutionResult } from "@tanstack/ai-code-mode";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import { createAgentOsIsolateDriver } from "../../src/index.ts";

describe.skipIf(process.env["SLOW"] !== "1").each([
  {
    code: "const end = Date.now() + 35_000; while (Date.now() < end) {} return 'done'",
    name: "long computation",
  },
  {
    code: 'return require("node:child_process").execFileSync("sh", ["-c", "sleep 35; printf done"]).toString()',
    name: "long shell command",
  },
])("$name", ({ code }) => {
  let result: ExecutionResult;

  beforeAll(async () => {
    const context = await createAgentOsIsolateDriver().createContext({
      bindings: {},
      timeout: 60_000,
    });

    result = await context.execute(code);

    await context.dispose();
  }, 70_000);

  it("is stopped by the timeout only, not by an agentOS limit", () => {
    expect(result).toMatchObject({ success: true, value: "done" });
  });
});
