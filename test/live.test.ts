import { randomUUID } from "node:crypto";

import { chat, toolDefinition } from "@tanstack/ai";
import { claudeCodeText } from "@tanstack/ai-claude-code";
import { createCodeMode } from "@tanstack/ai-code-mode";
import { codexText } from "@tanstack/ai-codex";
import { defineSandbox, withSandbox } from "@tanstack/ai-sandbox";
import { localProcessSandbox } from "@tanstack/ai-sandbox-local-process";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { createDriver } from "./support/driver.ts";

const secret = randomUUID();

const getSecret = toolDefinition({
  description: "Get the secret",
  inputSchema: z.object({}),
  name: "getSecret",
  outputSchema: z.string(),
}).server(() => secret);

const approveCodeModeTool = {
  "mcp_servers.tanstack.tools.execute_typescript.approval_mode": '"approve"',
};

const sandbox = defineSandbox({
  fileEvents: false,
  id: "live",
  lifecycle: { destroyOnComplete: true, reuse: "none", snapshot: "none" },
  provider: localProcessSandbox(),
  workspace: { source: { type: "none" } },
});

describe.skipIf(process.env["LIVE"] !== "1").each([
  {
    adapter: claudeCodeText("claude-sonnet-5-5", { authMode: "host" }),
    cli: "Claude Code",
  },
  {
    adapter: codexText("gpt-6.2-sol", {
      authMode: "host",
      config: approveCodeModeTool,
      sandboxMode: "read-only",
    }),
    cli: "Codex",
  },
])("$cli", ({ adapter }) => {
  let answer = "";

  beforeAll(async () => {
    const { systemPrompt, tool } = createCodeMode({
      driver: createDriver(),
      tools: [getSecret],
    });

    const result = await chat({
      adapter,
      messages: [
        {
          content: "Use execute_typescript to get the secret. Reply with it.",
          role: "user",
        },
      ],
      middleware: [withSandbox(sandbox)],
      stream: false,
      systemPrompts: [systemPrompt],
      threadId: randomUUID(),
      toolChoice: { name: tool.name, type: "tool" },
      tools: [tool],
    });

    answer = result.text;
  }, 180_000);

  it("reads a host value through code mode", () => {
    expect(answer).toContain(secret);
  });
});
