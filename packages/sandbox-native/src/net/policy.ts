import { hostForSandbox } from "@tanstack/ai-sandbox";
import * as Equal from "effect/Equal";
import * as Match from "effect/Match";
import type * as Host from "effect/net/Host";
import * as NetAddress from "effect/net/NetAddress";
import * as Result from "effect/Result";

import { canonicalAddress, isPublicAddress } from "./address.ts";
import type { Authority } from "./authority.ts";
import { InvalidHost, parseHost } from "./host.ts";
import type { RequestHost } from "./host.ts";
import type { Masks } from "./masks.ts";
import type { Destination } from "./request.ts";

export type HostPattern =
  | { readonly _tag: "Address"; readonly address: NetAddress.IpAddress }
  | { readonly _tag: "Exact"; readonly name: Host.DomainName }
  | { readonly _tag: "Subdomains"; readonly parent: Host.DomainName };

export interface Policy {
  readonly allow: readonly HostPattern[];
  readonly bridgePorts?: () => readonly number[];
  readonly masking?: {
    readonly identityOf: Authority["Service"]["identityOf"];
    readonly masks: Masks;
  };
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

const matches = (host: RequestHost) =>
  Match.type<HostPattern>().pipe(
    Match.tag(
      "Address",
      ({ address }) =>
        host._tag === "Address" && Equal.equals(address, host.address)
    ),
    Match.tag(
      "Exact",
      ({ name }) => host._tag === "Name" && host.name === name
    ),
    Match.tag(
      "Subdomains",
      ({ parent }) => host._tag === "Name" && host.name.endsWith(`.${parent}`)
    ),
    Match.exhaustive
  );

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

export const allowsBridge = (policy: Policy, { host, port }: Destination) =>
  host._tag === "Address" &&
  NetAddress.formatIp(canonicalAddress(host.address)) ===
    hostForSandbox("seatbelt") &&
  (policy.bridgePorts?.() ?? []).includes(port);
