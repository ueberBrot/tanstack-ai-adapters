import { toolDefinition } from "@tanstack/ai";
import type { ExecutionResult } from "@tanstack/ai-code-mode";
import * as Schema from "effect/Schema";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import {
  createAgentOsCodeMode,
  createAgentOsIsolateDriver,
} from "../../src/index.ts";
import type { AgentOsCodeModeConfig } from "../../src/index.ts";
import { toolSchema } from "../tool-schema.ts";

const anyObject = toolSchema(Schema.Record(Schema.String, Schema.Unknown));

const echo = toolDefinition({
  description: "Return the input",
  inputSchema: anyObject,
  name: "echo",
  outputSchema: anyObject,
}).server((input) => input);

const describeFor = (vm?: AgentOsCodeModeConfig["vm"]) => {
  const { systemPrompt, tools } = createAgentOsCodeMode({
    tools: [echo],
    ...(vm && { vm }),
  });

  return [systemPrompt, tools[0]?.description];
};

describe("VM description for the model", () => {
  it.each<{ text: string; vm?: AgentOsCodeModeConfig["vm"] }>([
    { text: "There is no internet access." },
    {
      text: "Internet access is available. Use `fetch` for requests, because Python has no internet access.",
      vm: { permissions: { network: "allow" } },
    },
    {
      text: "Internet access is limited.",
      vm: { permissions: { network: { rules: [] } } },
    },
  ])("says in the prompt and the tool: $text", ({ text, vm }) => {
    expect(describeFor(vm)).toStrictEqual([
      expect.stringContaining(text),
      expect.stringContaining(text),
    ]);
  });

  it("mentions the shell only when it is installed", () => {
    expect(describeFor()).toStrictEqual([
      expect.stringContaining("shell commands"),
      expect.stringContaining("shell commands"),
    ]);

    expect(describeFor({ defaultSoftware: false })).toStrictEqual([
      expect.not.stringContaining("shell commands"),
      expect.not.stringContaining("shell commands"),
    ]);
  });
});

describe("described features", () => {
  let result: ExecutionResult;

  // WARNING: The shell uses only built-in commands here, because a program that a shell starts in agentOS 0.5.0-rc.6 sometimes hangs.
  beforeAll(async () => {
    const context = await createAgentOsIsolateDriver().createContext({
      bindings: {},
    });

    result = await context.execute(`
      const { writeFileSync } = await import("node:fs");
      const { execFileSync } = await import("node:child_process");
      writeFileSync("/workspace/numbers.json", "[1, 2]");
      const python = "import json; print(sum(json.load(open('/workspace/numbers.json'))))";
      return [
        execFileSync("sh", ["-c", "read -r line < /workspace/numbers.json; echo $line"]).toString(),
        execFileSync("python3", ["-c", python]).toString(),
      ];
    `);

    await context.dispose();
  }, 30_000);

  it("shares files between Node.js, the shell and Python", () => {
    expect(result.value).toStrictEqual(["[1, 2]\n", "3\n"]);
  });
});
