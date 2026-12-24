import { defineChatMiddleware } from "@tanstack/ai";
import type { CapabilityContext } from "@tanstack/ai";
import {
  getSandbox,
  nodeHttpBridgeProvisioner,
  provideToolBridgeProvisioner,
  SandboxCapability,
  ToolBridgeProvisionerCapability,
} from "@tanstack/ai-sandbox";
import type {
  ProvisionedBridge,
  SandboxHandle,
  ToolBridgeProvisioner,
} from "@tanstack/ai-sandbox";
import * as Url from "effect/http/Url";
import * as Result from "effect/Result";

import { reportHost, reportPath } from "../net/blocked.ts";
import { publishedPorts, reservedPorts } from "../net/reservedPorts.ts";
import { Networks } from "../platform/network.ts";
import {
  countSentEvent,
  startBlockedEvents,
  stopBlockedEvents,
} from "./blockedEvents.ts";
import type { Sandbox } from "./sandbox.ts";

export type Channel = Pick<
  Sandbox,
  "blockedListeners" | "bridgePorts" | "network" | "reportBlocked"
>;

const channelOf = new WeakMap<SandboxHandle, Channel>();

export const acceptBridges = (handle: SandboxHandle, channel: Channel) => {
  channelOf.set(handle, channel);
};

const bridgeTries = 10;

const reserveBridge = async (
  provision: () => Promise<ProvisionedBridge>,
  ports: Set<number>,
  triesLeft = bridgeTries
): Promise<{ readonly bridge: ProvisionedBridge; readonly port: number }> => {
  const bridge = await provision();

  const port = Number(Result.getOrThrow(Url.fromString(bridge.url)).port);

  if (!publishedPorts.has(port)) {
    ports.add(port);

    reservedPorts.add(port);

    return { bridge, port };
  }

  try {
    if (triesLeft === 1) {
      throw new Error(
        `The tool bridge of this run did not open: the system gave it ${bridgeTries} ports, and each one is in publishPorts of a sandbox. Publish fewer ports, or ports below the range that the system gives out`
      );
    }

    return await reserveBridge(provision, ports, triesLeft - 1);
  } finally {
    await bridge.close();
  }
};

export const runBridgeProvisioner = (
  run: CapabilityContext,
  provisioner: ToolBridgeProvisioner = nodeHttpBridgeProvisioner
) =>
  ({
    provision: async (tools, options) => {
      const ports = channelOf.get(getSandbox(run))?.bridgePorts;

      const provision = async () => await provisioner.provision(tools, options);

      if (ports === undefined) {
        return await provision();
      }

      const { bridge, port } = await reserveBridge(provision, ports);

      let reserved = true;

      return {
        ...bridge,
        close: async () => {
          if (reserved) {
            reserved = false;

            ports.delete(port);

            reservedPorts.delete(port);
          }

          await bridge.close();
        },
      };
    },
  }) satisfies ToolBridgeProvisioner;

const networkPrompt = [
  "Your commands reach the network only through a proxy that blocks some hosts.",
  `When a request fails with status 403, run \`curl -s http://${reportHost}${reportPath}\`: it names the hosts that were blocked and says why.`,
  "Do not work around a blocked host. Tell the user which host was blocked and why.",
].join(" ");

export const bridgeMiddleware = (name: string) =>
  defineChatMiddleware({
    onAbort: stopBlockedEvents,
    onChunk: countSentEvent,
    onConfig: (run, { systemPrompts }) =>
      run.phase === "init" &&
      Networks.$is("Proxy")(channelOf.get(getSandbox(run))?.network)
        ? { systemPrompts: [...systemPrompts, networkPrompt] }
        : undefined,
    onError: stopBlockedEvents,
    onFinish: stopBlockedEvents,
    provides: [ToolBridgeProvisionerCapability],
    requires: [SandboxCapability],
    setup: (run) => {
      provideToolBridgeProvisioner(run, runBridgeProvisioner(run));

      const sandbox = getSandbox(run);
      const channel = channelOf.get(sandbox);

      if (channel?.reportBlocked === true) {
        startBlockedEvents(run, sandbox.id, channel.blockedListeners);
      }
    },
    name,
  });
