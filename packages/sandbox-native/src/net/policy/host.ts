import * as Data from "effect/Data";
import * as Host from "effect/net/Host";
import * as NetAddress from "effect/net/NetAddress";
import * as Result from "effect/Result";

import { canonicalAddress } from "./address.ts";

export class InvalidHost extends Data.TaggedError("InvalidHost")<{
  readonly input: string;
  readonly reason: string;
}> {}

const invalid = (input: string, reason: string) =>
  Result.fail(new InvalidHost({ input, reason }));

const canonicalHost: (
  input: string,
  host: Host.Host
) => Result.Result<Host.Host, InvalidHost> = (input, host) => {
  if (NetAddress.isIpAddress(host)) {
    return Result.succeed(canonicalAddress(host));
  }

  if (NetAddress.isScopedIpv6Literal(host)) {
    return invalid(input, "an address with a zone is not supported");
  }

  return host === "."
    ? invalid(input, "the root domain is not a host")
    : Result.succeed(Host.toRelative(host));
};

const orInvalid = <A>(
  input: string,
  parsed: Result.Result<A, NetAddress.NetAddressError>
) =>
  Result.mapError(
    parsed,
    ({ message }) => new InvalidHost({ input, reason: message })
  );

export const parseHost = (input: string) =>
  orInvalid<Host.Host>(
    input,
    input.startsWith("[") && input.endsWith("]")
      ? NetAddress.ipv6FromString(input.slice(1, -1))
      : Host.hostFromString(input)
  ).pipe(Result.flatMap((host) => canonicalHost(input, host)));

export const parseHostPort = (input: string) =>
  orInvalid(input, Host.hostPortFromString(input)).pipe(
    Result.filterOrFail(
      ({ port }) => port > 0,
      () => new InvalidHost({ input, reason: "port 0 is not supported" })
    ),
    Result.flatMap(({ host, port }) =>
      canonicalHost(input, host).pipe(
        Result.map((canonical) => Host.hostPortUnsafe(canonical, port))
      )
    )
  );
