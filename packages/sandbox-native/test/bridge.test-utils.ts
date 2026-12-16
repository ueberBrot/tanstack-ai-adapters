import { chat, toolDefinition } from "@tanstack/ai";
import {
  defineSandbox,
  getSandbox,
  getToolBridgeProvisioner,
  nodeHttpBridgeProvisioner,
  withSandbox,
} from "@tanstack/ai-sandbox";
import type {
  ProvisionedBridge,
  SandboxHandle,
  SandboxProvider,
} from "@tanstack/ai-sandbox";
import { fakeText } from "@tanstack/ai/testing";
import { uuidV4Unsafe } from "effect/crypto/SecureRandom";

import { quote } from "./native.test-utils.ts";
import { native } from "./platform.test-utils.ts";

const echoTool = toolDefinition({
  description: "Returns the text it gets.",
  inputSchema: {
    properties: { text: { type: "string" } },
    required: ["text"],
    type: "object",
  },
  name: "echo",
}).server(() => "echo-ok");

export const toolCall = (bridge: ProvisionedBridge, flags = "") => {
  const body = JSON.stringify({
    id: 1,
    jsonrpc: "2.0",
    method: "tools/call",
    params: { arguments: { text: "hi" }, name: "echo" },
  });

  const authorization = `Authorization: Bearer ${bridge.token}`;

  return [
    "curl -s --max-time 5",
    flags,
    "-H 'Content-Type: application/json'",
    "-H 'Accept: application/json, text/event-stream'",
    `-H ${quote(authorization)}`,
    `-d ${quote(body)}`,
    quote(bridge.url),
    "| grep -o echo-ok || echo blocked",
  ].join(" ");
};

export interface BridgeRun {
  readonly bridge: ProvisionedBridge;
  readonly sandbox: SandboxHandle;
}

export const inRun = async <A>(
  provider: SandboxProvider,
  body: (run: BridgeRun) => Promise<A>,
  withBridge = true
) => {
  const results: A[] = [];

  const adapter = fakeText();

  adapter.setResponses([
    async ({ request: { capabilities } }) => {
      if (capabilities === undefined) {
        return { error: "chat() gave the adapter no capabilities" };
      }

      const sandbox = getSandbox(capabilities);

      const provisioner =
        getToolBridgeProvisioner(capabilities, { optional: true }) ??
        nodeHttpBridgeProvisioner;

      const bridge = await provisioner.provision([echoTool], {
        provider: sandbox.provider,
        threadId: "escape",
      });

      try {
        results.push(await body({ bridge, sandbox }));
      } finally {
        await bridge.close();
      }

      return { text: "done" };
    },
  ]);

  const sandbox = withSandbox(
    defineSandbox({
      fileEvents: false,
      id: "seatbelt-escape",
      lifecycle: { destroyOnComplete: true, reuse: "none", snapshot: "none" },
      workspace: { source: { type: "none" } },
      provider,
    })
  );

  await chat({
    adapter,
    messages: [{ content: "Use the tool bridge.", role: "user" }],
    middleware: withBridge ? [sandbox, native.bridge] : [sandbox],
    stream: false,
    threadId: uuidV4Unsafe(),
  });

  return results;
};
