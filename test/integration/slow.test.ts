import type { ExecutionResult } from "@tanstack/ai-code-mode";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import { createAgentOsIsolateDriver } from "../../src/index.ts";

describe.skipIf(process.env["SLOW"] !== "1")("long computation", () => {
  let result: ExecutionResult;

  beforeAll(async () => {
    const context = await createAgentOsIsolateDriver().createContext({
      bindings: {},
      timeout: 60_000,
    });

    result = await context.execute(
      "const end = Date.now() + 35_000; while (Date.now() < end) {} return 'done'"
    );

    await context.dispose();
  }, 70_000);

  it("is stopped by the timeout only, not by the agentOS CPU limit", () => {
    expect(result).toMatchObject({ success: true, value: "done" });
  });
});
