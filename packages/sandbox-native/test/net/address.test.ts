import { describe, expect, it } from "@effect/vitest";
import * as NetAddress from "effect/net/NetAddress";
import * as Schema from "effect/Schema";

import { isPublicAddress } from "../../src/net/address.ts";

const Octet = Schema.Int.check(Schema.isBetween({ maximum: 255, minimum: 0 }));

const Ipv4 = Schema.Tuple([Octet, Octet, Octet, Octet]);

const isPublic = (address: string) =>
  isPublicAddress(NetAddress.ipFromStringUnsafe(address));

const specialPurpose = [
  "0.0.0.0 to 0.255.255.255",
  "10.0.0.0 to 10.255.255.255",
  "100.64.0.0 to 100.127.255.255",
  "127.0.0.0 to 127.255.255.255",
  "169.254.0.0 to 169.254.255.255",
  "172.16.0.0 to 172.31.255.255",
  "192.0.0.0 to 192.0.0.255",
  "192.0.2.0 to 192.0.2.255",
  "192.88.99.0 to 192.88.99.255",
  "192.168.0.0 to 192.168.255.255",
  "198.18.0.0 to 198.19.255.255",
  "198.51.100.0 to 198.51.100.255",
  "203.0.113.0 to 203.0.113.255",
  "224.0.0.0 to 239.255.255.255",
  "240.0.0.0 to 255.255.255.255",
  ":: to 1fff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
  "2001:: to 2001:1ff:ffff:ffff:ffff:ffff:ffff:ffff",
  "2001:db8:: to 2001:db8:ffff:ffff:ffff:ffff:ffff:ffff",
  "2002:: to 2002:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
  "3fff:: to 3fff:fff:ffff:ffff:ffff:ffff:ffff:ffff",
  "4000:: to ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
];

const otherForms =
  "::1 ::7f00:1 ::101:101 ::fffe:101:101 ::ffff:0:7f00:1 64:ff9b::1:101:101 64:ff9b:1::1 2002:101:101::1 fc00::1 fe80::1 ff02::1".split(
    " "
  );

const between = [
  "1.0.0.0 to 9.255.255.255",
  "11.0.0.0 to 100.63.255.255",
  "100.128.0.0 to 126.255.255.255",
  "128.0.0.0 to 169.253.255.255",
  "169.255.0.0 to 172.15.255.255",
  "172.32.0.0 to 191.255.255.255",
  "192.0.1.0 to 192.0.1.255",
  "192.0.3.0 to 192.88.98.255",
  "192.88.100.0 to 192.167.255.255",
  "192.169.0.0 to 198.17.255.255",
  "198.20.0.0 to 198.51.99.255",
  "198.51.101.0 to 203.0.112.255",
  "203.0.114.0 to 223.255.255.255",
  "2000:: to 2000:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
  "2001:200:: to 2001:db7:ffff:ffff:ffff:ffff:ffff:ffff",
  "2001:db9:: to 2001:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
  "2003:: to 3ffe:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
  "3fff:1000:: to 3fff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
];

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
