import { describe, expect, it } from "@effect/vitest";
import * as NetAddress from "effect/net/NetAddress";
import * as Schema from "effect/Schema";

import { isPublicAddress } from "../../../src/net/policy/address.ts";
import { between, specialPurpose } from "./address.test-utils.ts";

const Octet = Schema.Int.check(Schema.isBetween({ maximum: 255, minimum: 0 }));

const Ipv4 = Schema.Tuple([Octet, Octet, Octet, Octet]);

const isPublic = (address: string) =>
  isPublicAddress(NetAddress.ipFromStringUnsafe(address));

const otherForms =
  "::1 ::7f00:1 ::101:101 ::fffe:101:101 ::ffff:0:7f00:1 64:ff9b::1:101:101 64:ff9b:1::1 2002:101:101::1 fc00::1 fe80::1 ff02::1".split(
    " "
  );

const ends = (ranges: readonly string[]) =>
  ranges.flatMap((range) => range.split(" to "));

describe("public addresses", () => {
  it("refuses the first and the last address of every special-purpose range, and the IPv6 forms that lead to one", () => {
    expect(
      [...ends(specialPurpose), ...otherForms].filter(isPublic)
    ).toStrictEqual([]);
  });

  it("accepts the addresses next to a special-purpose range", () => {
    expect(ends(between).filter((address) => !isPublic(address))).toStrictEqual(
      []
    );
  });

  it.prop(
    "classifies an IPv4 address the same inside IPv4-mapped and NAT64 IPv6",
    [Ipv4],
    ([octets]) => {
      const address = octets.join(".");
      const expected = isPublic(address);

      return (
        isPublic(`::ffff:${address}`) === expected &&
        isPublic(`64:ff9b::${address}`) === expected
      );
    }
  );
});
