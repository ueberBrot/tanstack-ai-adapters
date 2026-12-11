import * as Equal from "effect/Equal";
import type * as Host from "effect/net/Host";
import type * as NetAddress from "effect/net/NetAddress";
import * as Result from "effect/Result";

import { canonicalAddress, isPublicAddress } from "./address.ts";
import { InvalidHost, parseHost } from "./host.ts";
import type { RequestHost } from "./host.ts";

/**
 * One allow-list entry: an exact domain name, all subdomains of a name
 * (`*.example.com`, which does not match `example.com` itself), or one IP
 * address.
 */
export type HostPattern =
  | { readonly _tag: "Address"; readonly address: NetAddress.IpAddress }
  | { readonly _tag: "Exact"; readonly name: Host.DomainName }
  | { readonly _tag: "Subdomains"; readonly parent: Host.DomainName };

/** The network rules of one sandbox. */
export interface Policy {
  readonly allow: readonly HostPattern[];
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

/**
 * Parses one allow-list entry. Wildcards follow `@anthropic-ai/sandbox-runtime`
 * (Apache-2.0): only a leading `*.` is allowed, and it matches subdomains of
 * any depth but not the parent name.
 *
 * @param input - An entry such as `api.github.com`, `*.npmjs.org` or `127.0.0.1`.
 * @returns The pattern, or why the entry is invalid.
 */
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

/**
 * Tells whether a sandbox may send requests to a host.
 *
 * @param policy - The sandbox's rules.
 * @param host - The host the request names.
 * @returns `true` when an allow-list entry matches the host.
 */
export const allowsHost = (policy: Policy, host: RequestHost) =>
  policy.allow.some(matches(host));

/**
 * Tells whether the proxy may connect to an address for a sandbox: a public
 * address, or one that the allow-list names itself.
 *
 * @param policy - The sandbox's rules.
 * @param address - An address the host resolved to, or the host itself.
 * @returns `true` when the proxy may connect to it.
 */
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
