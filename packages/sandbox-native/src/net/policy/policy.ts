import { hostForSandbox } from "@tanstack/ai-sandbox";
import * as Data from "effect/Data";
import type * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Match from "effect/Match";
import * as Host from "effect/net/Host";
import * as NetAddress from "effect/net/NetAddress";
import * as Result from "effect/Result";

import { canonicalAddress, isPublicAddress } from "../address.ts";
import type { Blocked } from "../blocked.ts";
import { InvalidHost, parseHost } from "../host.ts";

export type HostPattern =
  | { readonly _tag: "Exact"; readonly host: Host.Host }
  | { readonly _tag: "Subdomains"; readonly parent: Host.DomainName };

export interface Policy {
  readonly allow: "all" | readonly HostPattern[];
  readonly bridgePorts?: () => readonly number[];
  readonly emitBlocked?: (blocked: Blocked) => Effect.Effect<void>;
  readonly onBlocked?: (blocked: Blocked) => Effect.Effect<void>;
}

const { Exact, Subdomains } = Data.taggedEnum<HostPattern>();

const toPattern = (input: string, wildcard: boolean) => (host: Host.Host) => {
  if (!wildcard) {
    return Result.succeed<HostPattern>(Exact({ host }));
  }

  return Host.isDomainName(host)
    ? Result.succeed<HostPattern>(Subdomains({ parent: host }))
    : Result.fail(
        new InvalidHost({ input, reason: "a wildcard cannot match addresses" })
      );
};

export const parseHostPattern = (input: string) => {
  if (input.toLowerCase() === "all") {
    return Result.fail(
      new InvalidHost({
        input,
        reason: 'write `allow: "all"`, without a list, for every public host',
      })
    );
  }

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

const matches = (host: Host.Host) =>
  Match.type<HostPattern>().pipe(
    Match.tag("Exact", (pattern) => Equal.equals(pattern.host, host)),
    Match.tag(
      "Subdomains",
      ({ parent }) => Host.isDomainName(host) && host.endsWith(`.${parent}`)
    ),
    Match.exhaustive
  );

export const allowsHost = ({ allow }: Policy, host: Host.Host) =>
  allow === "all"
    ? Host.isDomainName(host) ||
      (NetAddress.isIpAddress(host) && isPublicAddress(host))
    : allow.some(matches(host));

export const allowsAddress = (
  policy: Policy,
  address: NetAddress.IpAddress
) => {
  const canonical = canonicalAddress(address);

  return isPublicAddress(canonical) || allowsHost(policy, canonical);
};

export const allowsBridge = (policy: Policy, { host, port }: Host.HostPort) =>
  NetAddress.isIpAddress(host) &&
  NetAddress.formatIp(canonicalAddress(host)) === hostForSandbox("seatbelt") &&
  (policy.bridgePorts?.() ?? []).includes(port);
