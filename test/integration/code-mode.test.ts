import { LLMock } from "@copilotkit/aimock";
import { chat, toolDefinition } from "@tanstack/ai";
import { createAnthropicChat } from "@tanstack/ai-anthropic";
import { createOpenaiChat } from "@tanstack/ai-openai";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { createAgentOsCodeMode } from "../../src/index.ts";

const llm = new LLMock({ port: 0 });

const add = toolDefinition({
  description: "Add two numbers",
  inputSchema: z.object({ a: z.number(), b: z.number() }),
  name: "add",
  outputSchema: z.number(),
}).server(({ a, b }) => a + b);

describe("code mode", () => {
  beforeAll(async () => {
    llm.on(
      { hasToolResult: false, userMessage: "add" },
      {
        toolCalls: [
          {
            arguments: JSON.stringify({
              typescriptCode:
                "const sum: number = await external_add({ a: 20, b: 22 }); return { sum }",
            }),
            name: "execute_typescript",
          },
        ],
      }
    );

    llm.on({ toolResultContains: '"sum":42' }, { content: "The sum is 42." });

    await llm.start();
  });

  afterAll(async () => {
    await llm.stop();
  });

  it.each([
    {
      createAdapter: () =>
        createAnthropicChat("claude-sonnet-5-5", "test", { baseURL: llm.url }),
      provider: "Anthropic",
    },
    {
      createAdapter: () =>
        createOpenaiChat("gpt-5.2", "test", { baseURL: `${llm.url}/v1` }),
      provider: "OpenAI",
    },
  ])(
    "runs the program from $provider and sends the result back",
    async ({ createAdapter }) => {
      const { systemPrompt, tools } = createAgentOsCodeMode({ tools: [add] });

      const result = await chat({
        adapter: createAdapter(),
        messages: [{ content: "add", role: "user" }],
        stream: false,
        systemPrompts: [systemPrompt],
        threadId: "test",
        tools,
      });

      expect(result.text).toBe("The sum is 42.");
    }
  );
});
