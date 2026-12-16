import type { CapabilityContext } from "@tanstack/ai";
import { getSandbox, nodeHttpBridgeProvisioner } from "@tanstack/ai-sandbox";
import type {
  SandboxHandle,
  ToolBridgeProvisioner,
} from "@tanstack/ai-sandbox";
import * as Url from "effect/http/Url";
import * as Result from "effect/Result";

import { reservedPorts } from "../net/reservedPorts.ts";

const bridgePortsOf = new WeakMap<SandboxHandle, Set<number>>();

export const acceptBridges = (handle: SandboxHandle, ports: Set<number>) => {
  bridgePortsOf.set(handle, ports);
};

export const runBridgeProvisioner = (run: CapabilityContext) =>
  ({
    provision: async (tools, options) => {
      const ports = bridgePortsOf.get(getSandbox(run));

      const bridge = await nodeHttpBridgeProvisioner.provision(tools, options);

      if (ports === undefined) {
        return bridge;
      }

      const port = Number(Result.getOrThrow(Url.fromString(bridge.url)).port);

      ports.add(port);

      reservedPorts.add(port);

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
