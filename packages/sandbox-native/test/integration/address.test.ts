import { describe, expect, it } from "@effect/vitest";
import * as NetAddress from "effect/net/NetAddress";
import * as Schema from "effect/Schema";

import { isPublicAddress } from "../../src/address.ts";

const Octet = Schema.Int.check(Schema.isBetween({ maximum: 255, minimum: 0 }));

const Segment = Schema.Int.check(
  Schema.isBetween({ maximum: 0xff_ff, minimum: 0 })
);

const Ipv4 = Schema.Tuple([Octet, Octet, Octet, Octet]);

const Ipv6 = Schema.Tuple([
  Segment,
  Segment,
  Segment,
  Segment,
  Segment,
  Segment,
  Segment,
  Segment,
]);

const ipv4 = (octets: readonly number[]) =>
  NetAddress.ipFromStringUnsafe(octets.join("."));

const ipv6 = (segments: readonly number[]) =>
  NetAddress.ipFromStringUnsafe(
    segments.map((segment) => segment.toString(16)).join(":")
  );

const mappedPrefix = [0, 0, 0, 0, 0, 0xff_ff];

const nat64Prefix = [0x64, 0xff_9b, 0, 0, 0, 0];

const hasPrefix = (segments: readonly number[], prefix: readonly number[]) =>
  prefix.every((segment, index) => segments[index] === segment);

const lastOctets = (segments: readonly number[]) =>
  segments
    .slice(6)
    .flatMap((segment) => [Math.floor(segment / 0x1_00), segment % 0x1_00]);

const ipv4Ranges = [
  { name: "0.0.0.0/8, this network", place: (o) => [0, o[1], o[2], o[3]] },
  { name: "10.0.0.0/8, private", place: (o) => [10, o[1], o[2], o[3]] },
  {
    name: "100.64.0.0/10, shared address space",
    place: (o) => [100, 64 + (o[1] % 64), o[2], o[3]],
  },
  { name: "127.0.0.0/8, loopback", place: (o) => [127, o[1], o[2], o[3]] },
  {
    name: "169.254.0.0/16, link-local and cloud metadata",
    place: (o) => [169, 254, o[2], o[3]],
  },
  {
    name: "172.16.0.0/12, private",
    place: (o) => [172, 16 + (o[1] % 16), o[2], o[3]],
  },
  {
    name: "192.168.0.0/16, private",
    place: (o) => [192, 168, o[2], o[3]],
  },
  {
    name: "224.0.0.0/3, multicast, reserved and broadcast",
    place: (o) => [224 + (o[0] % 32), o[1], o[2], o[3]],
  },
] satisfies {
  name: string;
  place: (octets: readonly [number, number, number, number]) => number[];
}[];

const ipv6Ranges = [
  {
    name: "fc00::/7, unique local",
    place: ([first, ...rest]) => [0xfc_00 + (first % 0x2_00), ...rest],
  },
  {
    name: "fe80::/10, link-local",
    place: ([first, ...rest]) => [0xfe_80 + (first % 0x40), ...rest],
  },
  {
    name: "ff00::/8, multicast",
    place: ([first, ...rest]) => [0xff_00 + (first % 0x1_00), ...rest],
  },
] satisfies {
  name: string;
  place: (segments: readonly [number, ...number[]]) => number[];
}[];

describe("public addresses", () => {
  for (const { name, place } of ipv4Ranges) {
    it.prop(
      `refuses every address in ${name}`,
      [Ipv4],
      ([octets]) => !isPublicAddress(ipv4(place(octets)))
    );
  }

  for (const { name, place } of ipv6Ranges) {
    it.prop(
      `refuses every address in ${name}`,
      [Ipv6],
      ([segments]) => !isPublicAddress(ipv6(place(segments)))
    );
  }

  it.prop(
    "refuses every IPv6 address outside 2000::/3 unless it embeds a public IPv4 address",
    [Ipv6],
    ([[first, ...rest]]) => {
      const head = first % 0xc0_00;
      const segments = [head < 0x20_00 ? head : head + 0x20_00, ...rest];

      const embedsIpv4 =
        hasPrefix(segments, mappedPrefix) || hasPrefix(segments, nat64Prefix);

      return (
        isPublicAddress(ipv6(segments)) ===
        (embedsIpv4 && isPublicAddress(ipv4(lastOctets(segments))))
      );
    }
  );

  it.prop(
    "classifies an IPv4 address the same inside IPv4-mapped and NAT64 IPv6",
    [Ipv4],
    ([octets]) => {
      const expected = isPublicAddress(ipv4(octets));

      return (
        isPublicAddress(
          NetAddress.ipFromStringUnsafe(`::ffff:${octets.join(".")}`)
        ) === expected &&
        isPublicAddress(
          NetAddress.ipFromStringUnsafe(`64:ff9b::${octets.join(".")}`)
        ) === expected
      );
    }
  );

  it.each([
    { address: ipv4([1, 1, 1, 1]), expected: true, name: "Cloudflare DNS" },
    { address: ipv4([151, 101, 1, 69]), expected: true, name: "a CDN host" },
    {
      address: ipv6([0x26_06, 0x47_00, 0x47_00, 0, 0, 0, 0, 0x11_11]),
      expected: true,
      name: "Cloudflare DNS over IPv6",
    },
    {
      address: ipv6([0x20_01, 0x48_60, 0x48_60, 0, 0, 0, 0, 0x88_88]),
      expected: true,
      name: "Google DNS over IPv6",
    },
    {
      address: ipv6([0, 0, 0, 0, 0, 0, 0, 1]),
      expected: false,
      name: "the IPv6 loopback",
    },
    {
      address: ipv6([0, 0, 0, 0, 0, 0, 0, 0]),
      expected: false,
      name: "the IPv6 unspecified address",
    },
    {
      address: ipv4([255, 255, 255, 255]),
      expected: false,
      name: "the IPv4 broadcast address",
    },
    {
      address: ipv6([0x20_01, 0xd_b8, 0, 0, 0, 0, 0, 1]),
      expected: false,
      name: "an IPv6 documentation address",
    },
    {
      address: ipv6([0, 0, 0, 0, 0xff_ff, 0, 0x7f_00, 1]),
      expected: false,
      name: "an IPv4-translated loopback address",
    },
    {
      address: ipv6([0, 0, 0, 0, 0, 0, 0x7f_00, 1]),
      expected: false,
      name: "an IPv4-compatible loopback address",
    },
    {
      address: ipv6([0, 0, 0, 0, 0, 0, 0x1_01, 0x1_01]),
      expected: false,
      name: "an IPv4-compatible public address",
    },
    {
      address: ipv6([0x40_00, 0, 0, 0, 0, 0, 0, 1]),
      expected: false,
      name: "an address outside 2000::/3",
    },
    {
      address: ipv6([0x20_01, 0, 0, 0, 0, 0, 0x7f_00, 1]),
      expected: false,
      name: "a Teredo address",
    },
    {
      address: ipv6([0x20_02, 0x7f_00, 1, 0, 0, 0, 0, 1]),
      expected: false,
      name: "a 6to4 address",
    },
    {
      address: ipv6([0x3f_ff, 0, 0, 0, 0, 0, 0, 1]),
      expected: false,
      name: "an address in the 3fff::/20 documentation range",
    },
  ])("classifies $name as public: $expected", ({ address, expected }) => {
    expect(isPublicAddress(address)).toBe(expected);
  });
});
