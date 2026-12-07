import { randomUUID } from "node:crypto";

import { chat, toolDefinition } from "@tanstack/ai";
import { claudeCodeText } from "@tanstack/ai-claude-code";
import { createCodeMode } from "@tanstack/ai-code-mode";
import { codexText } from "@tanstack/ai-codex";
import { defineSandbox, withSandbox } from "@tanstack/ai-sandbox";
import { localProcessSandbox } from "@tanstack/ai-sandbox-local-process";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { createDriver } from "./support/driver.ts";

// Uses the local CLI logins and their plans, so it runs only on request:
// LIVE=1 vp test tests/live.test.ts
describe.skipIf(process.env["LIVE"] !== "1")("live model", () => {
  it.each([
    {
      adapter: claudeCodeText("claude-sonnet-5-5", { authMode: "host" }),
      cli: "Claude Code",
    },
    {
      adapter: codexText("gpt-6.1-sol", {
        authMode: "host",
        config: {
          // Codex otherwise rejects the tool, because nobody can approve it.
          "mcp_servers.tanstack.tools.execute_typescript.approval_mode":
            '"approve"',
        },
        sandboxMode: "read-only",
      }),
      cli: "Codex",
    },
  ])(
    "lets $cli read a host value through code mode",
    async ({ adapter }) => {
      const secret = randomUUID();

      const getSecret = toolDefinition({
        description: "Get the secret",
        inputSchema: z.object({}),
        name: "getSecret",
        outputSchema: z.string(),
      }).server(async () => secret);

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
        middleware: [
          withSandbox(
            defineSandbox({
              fileEvents: false,
              id: "live",
              lifecycle: {
                destroyOnComplete: true,
                reuse: "none",
                snapshot: "none",
              },
              provider: localProcessSandbox(),
              workspace: { source: { type: "none" } },
            })
          ),
        ],
        stream: false,
        systemPrompts: [systemPrompt],
        threadId: randomUUID(),
        // Claude Code then has no tools of its own. Codex always keeps its own.
        toolChoice: { name: tool.name, type: "tool" },
        tools: [tool],
      });

      expect(result.text).toContain(secret);
    },
    180_000
  );
});
