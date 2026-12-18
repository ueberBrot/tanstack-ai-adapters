import { describe, expect, it } from "@effect/vitest";
import { chat, toolDefinition } from "@tanstack/ai";
import type { SystemPrompt } from "@tanstack/ai";
import { defineSandbox, withSandbox } from "@tanstack/ai-sandbox";
import type { SandboxPolicy, SandboxProvider } from "@tanstack/ai-sandbox";
import { fakeText } from "@tanstack/ai/testing";
import { uuidV4Unsafe } from "effect/crypto/SecureRandom";

import { withBubblewrapBridge } from "../../../src/Bubblewrap.ts";
import { withSeatbeltBridge } from "../../../src/Seatbelt.ts";
import { isSupported, nativeSandbox } from "../../platform.test-utils.ts";

const waitTool = toolDefinition({
  description: "Waits.",
  inputSchema: { properties: {}, type: "object" },
  name: "wait",
}).server(() => "waited");

const promptsOfRun = async (
  provider: SandboxProvider,
  bridge: typeof withSeatbeltBridge,
  policy: SandboxPolicy = {}
) => {
  const seen: (readonly SystemPrompt[])[] = [];
  const adapter = fakeText();

  adapter.setResponses([
    ({ request }) => {
      seen.push(request.systemPrompts ?? []);

      return { toolCalls: [{ name: "wait" }] };
    },
    ({ request }) => {
      seen.push(request.systemPrompts ?? []);

      return { text: "done" };
    },
  ]);

  const sandbox = defineSandbox({
    fileEvents: false,
    id: "network-prompt",
    lifecycle: { destroyOnComplete: true, reuse: "none", snapshot: "none" },
    workspace: { source: { type: "none" } },
    provider,
    policy,
  });

  await chat({
    messages: [{ content: "Wait once.", role: "user" }],
    middleware: [withSandbox(sandbox), bridge],
    stream: false,
    systemPrompts: ["Be brief."],
    threadId: uuidV4Unsafe(),
    tools: [waitTool],
    adapter,
  });

  return seen;
};

const otherProvider = () => {
  const provider = nativeSandbox();

  return {
    ...provider,
    create: async (input) => ({ ...(await provider.create(input)) }),
  } satisfies SandboxProvider;
};

const networkPrompt: unknown = expect.stringMatching(
  /403.*curl -s http:\/\/tanstack-sandbox\.internal\/blocked.*which host was blocked/u
);

describe.skipIf(!isSupported)("the system prompt about the network", () => {
  it.each([
    { bridge: withSeatbeltBridge, name: "withSeatbeltBridge" },
    { bridge: withBubblewrapBridge, name: "withBubblewrapBridge" },
  ])(
    "is there once in each model call of a run with $name",
    async ({ bridge }) => {
      await expect(
        promptsOfRun(nativeSandbox(), bridge)
      ).resolves.toStrictEqual([
        ["Be brief.", networkPrompt],
        ["Be brief.", networkPrompt],
      ]);
    }
  );

  it.each([
    {
      name: "a sandbox without network",
      policy: { capabilities: { network: "deny" } },
      provider: () => nativeSandbox(),
    },
    {
      name: "a sandbox of another provider",
      policy: {},
      provider: otherProvider,
    },
  ] satisfies {
    name: string;
    policy: SandboxPolicy;
    provider: () => SandboxProvider;
  }[])("is not there for $name", async ({ policy, provider }) => {
    await expect(
      promptsOfRun(provider(), withSeatbeltBridge, policy)
    ).resolves.toStrictEqual([["Be brief."], ["Be brief."]]);
  });
});
