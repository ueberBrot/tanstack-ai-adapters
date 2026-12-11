import * as Data from "effect/Data";
import * as Host from "effect/net/Host";
import * as NetAddress from "effect/net/NetAddress";
import * as Result from "effect/Result";

import { canonicalAddress } from "./address.ts";

export type RequestHost =
  | { readonly _tag: "Address"; readonly address: NetAddress.IpAddress }
  | { readonly _tag: "Name"; readonly name: Host.DomainName };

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
