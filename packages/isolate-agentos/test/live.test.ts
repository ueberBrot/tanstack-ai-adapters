import { beforeAll, describe, expect, it } from "@effect/vitest";
import { chat, toolDefinition } from "@tanstack/ai";
import { claudeCodeText } from "@tanstack/ai-claude-code";
import { codexText } from "@tanstack/ai-codex";
import { defineSandbox, withSandbox } from "@tanstack/ai-sandbox";
import { localProcessSandbox } from "@tanstack/ai-sandbox-local-process";
import * as Config from "effect/Config";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { createAgentOsCodeMode } from "../src/index.ts";
import { toolSchema } from "./tool-schema.ts";

const report = SecureRandom.uuidV4Unsafe();

const reportHash = Digest.Digest.pipe(
  Effect.flatMap((digest) =>
    digest.digestHex(Digest.sha256, new TextEncoder().encode(report))
  ),
  Effect.provide(Digest.layerWebCrypto)
);

const pythonPlatformInTheVm = "emscripten";

const task = `Write one program for execute_typescript that does all of this:
1. Get the report and save it to a file.
2. Let Python read that file and print the SHA-256 hash of its content and the value of sys.platform.

Run everything inside execute_typescript, not with your own tools. Reply with the hash and the value of sys.platform.`;

const getReport = toolDefinition({
  description: "Get the report",
  inputSchema: toolSchema(Schema.Record(Schema.String, Schema.Unknown)),
  name: "getReport",
  outputSchema: toolSchema(Schema.String),
}).server(() => report);

const approveCodeModeTool = {
  "mcp_servers.tanstack.tools.execute_typescript.approval_mode": '"approve"',
};

const sandbox = defineSandbox({
  fileEvents: false,
  id: "live",
  lifecycle: { destroyOnComplete: true, reuse: "none", snapshot: "none" },
  provider: localProcessSandbox({ passEnv: ["USER"] }),
  workspace: { source: { type: "none" } },
});

const live = Effect.runSync(Config.String("LIVE").pipe(Config.withDefault("")));

describe.skipIf(live !== "1").each([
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
    const { systemPrompt, tool } = createAgentOsCodeMode({
      tools: [getReport],
    });

    const result = await chat({
      adapter,
      messages: [
        {
          content: task,
          role: "user",
        },
      ],
      middleware: [withSandbox(sandbox)],
      stream: false,
      systemPrompts: [systemPrompt],
      threadId: SecureRandom.uuidV4Unsafe(),
      toolChoice: { name: tool.name, type: "tool" },
      tools: [tool],
    });

    answer = result.text;
  }, 180_000);

  it.live(
    "uses a tool, a file and Python in the VM",
    Effect.fnUntraced(function* usesAToolAFile() {
      expect(answer).toContain(yield* reportHash);
      expect(answer).toContain(pythonPlatformInTheVm);
    })
  );
});
