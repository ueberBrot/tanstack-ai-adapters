import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Host from "effect/net/Host";
import * as NetAddress from "effect/net/NetAddress";

import { withoutOwnAddresses } from "../../src/net/ownAddress.ts";
import { publishedPorts, reservedPorts } from "../../src/net/reservedPorts.ts";
import { isLinux } from "../platform.test-utils.ts";
import { policyOf } from "./sharedProxy.test-utils.ts";

const own = "127.0.0.1";

const kept = (addresses: string, ...listed: readonly string[]) =>
  withoutOwnAddresses(
    policyOf(...listed),
    Host.hostPortFromStringUnsafe("example.org:443"),
    addresses
      .split(" ")
      .map((address) => NetAddress.ipFromStringUnsafe(address))
  ).pipe(
    Effect.match({
      onFailure: ({ _tag, reason }) => `${_tag}: ${reason}`,
      onSuccess: (found) => found.map(NetAddress.formatIp).join(" "),
    })
  );

describe("the addresses of a host that the proxy may connect to", () => {
  afterEach(() => {
    publishedPorts.clear();

    reservedPorts.clear();
  });

  it.effect.each([own, `::ffff:${own}`, `240.0.0.1 ${own}`])(
    "are none when one of %s belongs to this computer",
    (addresses) =>
      Effect.gen(function* noneOfThisComputer() {
        expect(yield* kept(addresses)).toBe(
          `Blocked: ${own} is an address of this computer`
        );
      })
  );

  it.effect(
    "are the listed ones of this computer, and the foreign ones, also behind NAT64, as they are",
    () =>
      Effect.gen(function* listedAndForeign() {
        const addresses = `${own} ::ffff:${own} 240.0.0.1 64:ff9b::f000:1`;

        expect(yield* kept(addresses, own)).toBe(addresses);
      })
  );

  it.effect.each([
    { name: "a sandbox published", ports: publishedPorts },
    { name: "a proxy channel or a tool bridge holds", ports: reservedPorts },
  ])(
    "are none for a port that $name, when a listed one belongs to this computer",
    ({ ports }) =>
      Effect.gen(function* noneForAHeldPort() {
        const foreign = "240.0.0.1 240.0.0.2";
        const listed = [own, ...foreign.split(" ")];

        ports.add(443);

        expect(yield* kept(`${foreign} ${own}`, ...listed)).toBe(
          `Blocked: ${own} is an address of this computer`
        );

        expect(yield* kept(foreign, ...listed)).toBe(foreign);
      })
  );

  it.effect.skipIf(!isLinux)("leave out those that cannot be checked", () =>
    Effect.gen(function* uncheckable() {
      expect(yield* kept("fe80::2 240.0.0.1 240.0.0.2")).toBe(
        "240.0.0.1 240.0.0.2"
      );

      expect(yield* kept("fe80::2 fe80::3")).toMatch(
        /^Refusal: Cannot connect to example\.org:443: .*EINVAL/u
      );
    })
  );
});
