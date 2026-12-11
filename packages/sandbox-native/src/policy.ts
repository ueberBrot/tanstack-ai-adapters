import { hostForSandbox } from "@tanstack/ai-sandbox";
import * as Equal from "effect/Equal";
import type * as Host from "effect/net/Host";
import * as NetAddress from "effect/net/NetAddress";
import * as Result from "effect/Result";

import { canonicalAddress, isPublicAddress } from "./address.ts";
import { InvalidHost, parseHost } from "./host.ts";
import type { RequestHost } from "./host.ts";
import type { Destination } from "./request.ts";

export type HostPattern =
  | { readonly _tag: "Address"; readonly address: NetAddress.IpAddress }
  | { readonly _tag: "Exact"; readonly name: Host.DomainName }
  | { readonly _tag: "Subdomains"; readonly parent: Host.DomainName };

export interface Policy {
  readonly allow: readonly HostPattern[];
  readonly bridgePorts?: () => readonly number[];
}

const toPattern = (input: string, wildcard: boolean) => (host: RequestHost) => {
  if (host._tag === "Address") {
    return wildcard
      ? Result.fail(
          new InvalidHost({
            input,
            reason: "a wildcard cannot match addresses",
          })
        )
      : Result.succeed<HostPattern>(host);
  }

  return Result.succeed<HostPattern>(
    wildcard
      ? { _tag: "Subdomains", parent: host.name }
      : { _tag: "Exact", name: host.name }
  );
};

export const parseHostPattern = (input: string) => {
  const wildcard = input.startsWith("*.");
  const host = wildcard ? input.slice(2) : input;

  return host.includes("*")
    ? Result.fail(
        new InvalidHost({
          input,
          reason: "a wildcard is allowed only as a leading `*.`",
        })
      )
    : parseHost(host).pipe(Result.flatMap(toPattern(input, wildcard)));
};

const matches = (host: RequestHost) => (pattern: HostPattern) => {
  switch (pattern._tag) {
    case "Address": {
      return (
        host._tag === "Address" && Equal.equals(pattern.address, host.address)
      );
    }

    case "Exact": {
      return host._tag === "Name" && host.name === pattern.name;
    }

    case "Subdomains": {
      return host._tag === "Name" && host.name.endsWith(`.${pattern.parent}`);
    }

    default: {
      return pattern satisfies never;
    }
  }
};

export const allowsHost = (policy: Policy, host: RequestHost) =>
  policy.allow.some(matches(host));

export const allowsAddress = (
  policy: Policy,
  address: NetAddress.IpAddress
) => {
  const canonical = canonicalAddress(address);

  return (
    isPublicAddress(canonical) ||
    allowsHost(policy, { _tag: "Address", address: canonical })
  );
};

/**
 * Tells whether a request goes to a host tool bridge that the sandbox was
 * handed. Such a bridge listens on the loopback address of
 * `hostForSandbox("seatbelt")`, and no other loopback port qualifies.
 *
 * @param policy - The sandbox's rules.
 * @param destination - Where the request goes.
 * @returns `true` for one of the sandbox's bridges.
 */
export const allowsBridge = (policy: Policy, { host, port }: Destination) =>
  host._tag === "Address" &&
  NetAddress.formatIp(canonicalAddress(host.address)) ===
    hostForSandbox("seatbelt") &&
  (policy.bridgePorts?.() ?? []).includes(port);
