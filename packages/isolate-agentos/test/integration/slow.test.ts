import type { ExecutionResult } from "@tanstack/ai-code-mode";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import { createAgentOsIsolateDriver } from "../../src/index.ts";

const slow = Effect.runSync(Config.String("SLOW").pipe(Config.withDefault("")));

describe.skipIf(slow !== "1").each([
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
