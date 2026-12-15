import type { CapabilityContext } from "@tanstack/ai";
import { getSandbox, nodeHttpBridgeProvisioner } from "@tanstack/ai-sandbox";
import type {
  SandboxHandle,
  ToolBridgeProvisioner,
} from "@tanstack/ai-sandbox";

import { reservedPorts } from "../reserved-ports.ts";

const bridgePortsOf = new WeakMap<SandboxHandle, Set<number>>();

export const acceptBridges = (handle: SandboxHandle, ports: Set<number>) => {
  bridgePortsOf.set(handle, ports);
};

export const runBridgeProvisioner = (run: CapabilityContext) =>
  ({
    provision: async (tools, options) => {
      const bridge = await nodeHttpBridgeProvisioner.provision(tools, options);

      const ports = bridgePortsOf.get(getSandbox(run));

      if (ports === undefined) {
        return bridge;
      }

      const port = Number(new URL(bridge.url).port);

      ports.add(port);

      reservedPorts.add(port);

      return {
        ...bridge,
        close: async () => {
          if (ports.delete(port)) {
            reservedPorts.delete(port);
          }

          await bridge.close();
        },
      };
    },
  }) satisfies ToolBridgeProvisioner;
