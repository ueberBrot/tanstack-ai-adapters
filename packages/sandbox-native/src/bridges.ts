import { nodeHttpBridgeProvisioner } from "@tanstack/ai-sandbox";
import type { ToolBridgeProvisioner } from "@tanstack/ai-sandbox";
import * as Predicate from "effect/Predicate";

/** The sandbox that a bridge belongs to. */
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

/**
 * Records every tool bridge that TanStack's default provisioner starts for
 * `provider`, until the bridge closes. Only this process can start one, so a
 * command cannot add a bridge to the record.
 *
 * @param provider - The provider name that harness adapters pass.
 */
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

/**
 * Gives a sandbox every unclaimed live bridge whose URL and token appear in
 * what the host hands it: a file it writes or a command it starts. A bridge
 * belongs to the first sandbox that gets it.
 *
 * @param owner - The sandbox.
 * @param handed - The file content or the command.
 */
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

/**
 * Lists the loopback ports of the live bridges that a sandbox claimed.
 *
 * @param owner - The sandbox.
 * @returns The ports.
 */
export const bridgePorts = (owner: BridgeOwner) =>
  [...live.entries()].flatMap(([port, bridge]) =>
    bridge.owner === owner ? [port] : []
  );
