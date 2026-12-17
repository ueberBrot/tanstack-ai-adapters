import * as NodeDatagramSocket from "@effect/platform-node-shared/NodeDatagramSocket";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Host from "effect/net/Host";
import * as NetAddress from "effect/net/NetAddress";

import { canonicalAddress } from "./address.ts";
import { Blocked } from "./blocked.ts";
import { allowsHost } from "./policy.ts";
import type { Policy } from "./policy.ts";
import { Refusal } from "./refusal.ts";

const isOwnAddress = (address: NetAddress.IpAddress, port: number) =>
  NodeDatagramSocket.make({ connect: { address, port } }).pipe(
    Effect.flatMap(({ reader }) => reader),
    Effect.map(({ address: local }) => Equal.equals(local.address, address)),
    Effect.scoped
  );

export const withoutOwnAddresses = Effect.fnUntraced(function* refuseOwn(
  policy: Policy,
  destination: Host.HostPort,
  addresses: readonly NetAddress.IpAddress[]
) {
  const [reachable] = yield* Effect.partition(addresses, (address) => {
    const canonical = canonicalAddress(address);

    return policy.allow !== "all" && allowsHost(policy, canonical)
      ? Effect.succeed({ own: false, address })
      : isOwnAddress(canonical, destination.port).pipe(
          Effect.map((own) => ({ address, own }))
        );
  });

  const own = reachable.find((candidate) => candidate.own);

  if (own !== undefined) {
    return yield* new Blocked({
      reason: `${NetAddress.formatIp(canonicalAddress(own.address))} is an address of this computer`,
      destination,
    });
  }

  if (!Arr.isReadonlyArrayNonEmpty(reachable)) {
    return yield* new Refusal({
      reason: `Cannot connect to ${Host.formatHostPort(destination)}: none of its addresses is reachable`,
      status: "BadGateway",
    });
  }

  return reachable.map(({ address }) => address);
});
