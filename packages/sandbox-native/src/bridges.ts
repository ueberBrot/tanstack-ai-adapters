import { nodeHttpBridgeProvisioner } from "@tanstack/ai-sandbox";
import type { ToolBridgeProvisioner } from "@tanstack/ai-sandbox";
import * as Predicate from "effect/Predicate";

export interface BridgeOwner {
  readonly _tag: "BridgeOwner";
}

interface LiveBridge {
  readonly token: string;
  readonly url: string;
  owner?: BridgeOwner;
}

const live = new Map<number, LiveBridge>();

const watched = new WeakSet<ToolBridgeProvisioner>();

const decoder = new TextDecoder();

export const watchBridges = (provider: string) => {
  if (watched.has(nodeHttpBridgeProvisioner)) {
    return;
  }

  watched.add(nodeHttpBridgeProvisioner);

  const provision = nodeHttpBridgeProvisioner.provision.bind(
    nodeHttpBridgeProvisioner
  );

  nodeHttpBridgeProvisioner.provision = async (tools, options) => {
    const bridge = await provision(tools, options);

    if (options.provider !== provider) {
      return bridge;
    }

    const port = Number(new URL(bridge.url).port);

    live.set(port, { token: bridge.token, url: bridge.url });

    return {
      ...bridge,
      close: async () => {
        live.delete(port);

        await bridge.close();
      },
    };
  };
};

export const claimBridges = (
  owner: BridgeOwner,
  handed: string | Uint8Array
) => {
  const text = Predicate.isUint8Array(handed) ? decoder.decode(handed) : handed;

  for (const bridge of live.values()) {
    if (
      bridge.owner === undefined &&
      text.includes(bridge.url) &&
      text.includes(bridge.token)
    ) {
      bridge.owner = owner;
    }
  }
};

export const bridgePorts = (owner: BridgeOwner) =>
  [...live.entries()].flatMap(([port, bridge]) =>
    bridge.owner === owner ? [port] : []
  );
