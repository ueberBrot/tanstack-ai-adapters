import type { CapabilityContext } from "@tanstack/ai";
import { getSandbox, nodeHttpBridgeProvisioner } from "@tanstack/ai-sandbox";
import type {
  SandboxHandle,
  ToolBridgeProvisioner,
} from "@tanstack/ai-sandbox";

import { releasePort, reservePort } from "../reserved-ports.ts";

const bridgePortsOf = new WeakMap<SandboxHandle, Set<number>>();

export const acceptBridges = (handle: SandboxHandle, ports: Set<number>) => {
  bridgePortsOf.set(handle, ports);
};

export const runBridgeProvisioner = (run: CapabilityContext) =>
  ({
    provision: async (tools, options) => {
      const bridge = await nodeHttpBridgeProvisioner.provision(tools, options);

      const handle = getSandbox(run, { optional: true });

      const ports =
        handle === undefined ? undefined : bridgePortsOf.get(handle);

      if (ports === undefined) {
        return bridge;
      }

      const port = Number(new URL(bridge.url).port);

      ports.add(port);

      reservePort(port);

      return {
        ...bridge,
        close: async () => {
          if (ports.delete(port)) {
            releasePort(port);
          }

          await bridge.close();
        },
      };
    },
  }) satisfies ToolBridgeProvisioner;
