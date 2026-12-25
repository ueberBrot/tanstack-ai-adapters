import * as NodeDatagramSocket from "@effect/platform-node-shared/NodeDatagramSocket";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Host from "effect/net/Host";
import * as NetAddress from "effect/net/NetAddress";

import { canonicalAddress } from "./address.ts";
import { Blocked } from "./blocked.ts";
import { Refusal } from "./http/refusal.ts";
import { allowsHost } from "./policy/policy.ts";
import type { Policy } from "./policy/policy.ts";
import { publishedPorts, reservedPorts } from "./reservedPorts.ts";

const isOwnAddress = (address: NetAddress.IpAddress) =>
  NodeDatagramSocket.make({ bind: { address } }).pipe(
    Effect.flatMap(({ reader }) => reader),
    Effect.scoped,
    Effect.as(true),
    Effect.catchReason(
      "DatagramSocketError",
      "DatagramSocketOpenError",
      (reason, error) =>
        reason.kind === "AddressNotAvailable"
          ? Effect.succeed(false)
          : Effect.fail(error)
    ),
    Effect.mapError(({ reason }) =>
      "cause" in reason ? String(reason.cause) : reason._tag
    )
  );

export const withoutOwnAddresses = Effect.fnUntraced(function* refuseOwn(
  policy: Policy,
  destination: Host.HostPort,
  addresses: readonly NetAddress.IpAddress[]
) {
  const { port } = destination;
  const isHeld = reservedPorts.has(port) || publishedPorts.has(port);

  const [usable, unchecked] = yield* Effect.partition(addresses, (address) => {
    const canonical = canonicalAddress(address);

    return !isHeld && policy.allow !== "all" && allowsHost(policy, canonical)
      ? Effect.succeed({ own: false, address })
      : isOwnAddress(canonical).pipe(Effect.map((own) => ({ address, own })));
  });

  const own = usable.find((candidate) => candidate.own);

  if (own !== undefined) {
    return yield* new Blocked({
      reason: `${NetAddress.formatIp(canonicalAddress(own.address))} is an address of this computer`,
      destination,
    });
  }

  if (!Arr.isReadonlyArrayNonEmpty(usable)) {
    return yield* new Refusal({
      reason: `Cannot connect to ${Host.formatHostPort(destination)}: ${unchecked.join(", ")}`,
      status: "BadGateway",
    });
  }

  return usable.map(({ address }) => address);
});
