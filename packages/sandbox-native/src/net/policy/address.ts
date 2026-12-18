import * as IpNetwork from "effect/net/IpNetwork";
import * as NetAddress from "effect/net/NetAddress";

type Ipv4 = NetAddress.Ipv4Octets;

type Ipv6 = NetAddress.Ipv6Segments;

const ipv4Networks: readonly (readonly [
  address: Ipv4,
  prefixLength: number,
])[] = [
  [[0, 0, 0, 0], 8],
  [[100, 64, 0, 0], 10],
  [[168, 63, 129, 16], 32],
  [[192, 0, 0, 0], 24],
  [[192, 0, 2, 0], 24],
  [[192, 88, 99, 0], 24],
  [[198, 18, 0, 0], 15],
  [[198, 51, 100, 0], 24],
  [[203, 0, 113, 0], 24],
  [[240, 0, 0, 0], 4],
];

const globalUnicast = IpNetwork.fromInputUnsafe({
  address: [0x20_00, 0, 0, 0, 0, 0, 0, 0],
  prefixLength: 3,
});

const ipv6Networks: readonly (readonly [
  address: Ipv6,
  prefixLength: number,
])[] = [
  [[0x20_01, 0, 0, 0, 0, 0, 0, 0], 23],
  [[0x20_01, 0xd_b8, 0, 0, 0, 0, 0, 0], 32],
  [[0x20_02, 0, 0, 0, 0, 0, 0, 0], 16],
  [[0x3f_ff, 0, 0, 0, 0, 0, 0, 0], 20],
];

const nonPublicNetworks = [...ipv4Networks, ...ipv6Networks].map(
  ([address, prefixLength]) =>
    IpNetwork.fromInputUnsafe({ address, prefixLength })
);

const nat64 = IpNetwork.fromInputUnsafe({
  address: [0x64, 0xff_9b, 0, 0, 0, 0, 0, 0],
  prefixLength: 96,
});

const specialPurpose: readonly ((address: NetAddress.IpAddress) => boolean)[] =
  [
    NetAddress.isLoopback,
    NetAddress.isLinkLocal,
    NetAddress.isMulticast,
    (address) =>
      NetAddress.isIpv4Address(address) && NetAddress.isPrivate(address),
    (address) =>
      nonPublicNetworks.some((network) => IpNetwork.contains(network, address)),
  ];

export const canonicalAddress = (address: NetAddress.IpAddress) =>
  NetAddress.isIpv6Address(address) && IpNetwork.contains(nat64, address)
    ? NetAddress.ipv4FromBytesUnsafe(
        Uint8Array.from(NetAddress.ipv6ToOctets(address).slice(12))
      )
    : NetAddress.toCanonical(address);

export const isPublicAddress = (address: NetAddress.IpAddress) => {
  const canonical = canonicalAddress(address);

  return (
    (NetAddress.isIpv4Address(canonical) ||
      IpNetwork.contains(globalUnicast, canonical)) &&
    !specialPurpose.some((isSpecial) => isSpecial(canonical))
  );
};
