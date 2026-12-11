import * as Data from "effect/Data";
import * as Host from "effect/net/Host";
import * as NetAddress from "effect/net/NetAddress";
import * as Result from "effect/Result";

import { canonicalAddress } from "./address.ts";

/** A host as a request or an allow-list entry names it. */
export type RequestHost =
  | { readonly _tag: "Address"; readonly address: NetAddress.IpAddress }
  | { readonly _tag: "Name"; readonly name: Host.DomainName };

/** A host or an allow-list entry that cannot be parsed. */
export class InvalidHost extends Data.TaggedError("InvalidHost")<{
  readonly input: string;
  readonly reason: string;
}> {}

const invalid = (input: string, reason: string) =>
  Result.fail(new InvalidHost({ input, reason }));

const fromAddress = (
  input: string,
  parsed: Result.Result<NetAddress.IpAddress, NetAddress.NetAddressError>
) =>
  Result.match(parsed, {
    onFailure: ({ message }) => invalid(input, message),
    onSuccess: (address) =>
      Result.succeed<RequestHost>({
        _tag: "Address",
        address: canonicalAddress(address),
      }),
  });

const fromName = (input: string) =>
  Result.match(Host.domainNameFromString(input), {
    onFailure: ({ message }) => invalid(input, message),
    onSuccess: (name) => {
      const relative = Host.toRelative(name);

      return relative.length === 0
        ? invalid(input, "the root domain is not a host")
        : Result.succeed<RequestHost>({ _tag: "Name", name: relative });
    },
  });

/**
 * Parses a host: a domain name, a dotted-decimal IPv4 address, or an IPv6
 * address with or without brackets. Names are lowercased and lose a trailing
 * dot. IPv4 shorthand such as `127.1` and names that end in a number are
 * refused, because resolvers read them as addresses.
 *
 * @param input - The host as written.
 * @returns The parsed host, or why it is invalid.
 */
export const parseHost = (input: string) => {
  if (input.startsWith("[") && input.endsWith("]")) {
    return fromAddress(input, NetAddress.ipv6FromString(input.slice(1, -1)));
  }

  if (input.includes(":")) {
    return fromAddress(input, NetAddress.ipv6FromString(input));
  }

  if (/^[\d.]+$/u.test(input)) {
    return fromAddress(input, NetAddress.ipv4FromString(input));
  }

  return fromName(input);
};
