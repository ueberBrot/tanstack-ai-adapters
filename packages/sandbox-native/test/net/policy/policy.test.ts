import { describe, expect, it } from "@effect/vitest";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { parseHost, parseHostPort } from "../../../src/net/host.ts";
import { hosts } from "../../../src/net/policy/Hosts.ts";
import { withModelHosts } from "../../../src/net/policy/modelHosts.ts";
import {
  allowsAddress,
  allowsBridge,
  allowsHost,
  parseHostPattern,
} from "../../../src/net/policy/policy.ts";
import { between, specialPurpose } from "../address.test-utils.ts";

const Label = Schema.String.check(
  Schema.isPattern(/^[a-z](?:[a-z0-9-]{0,14}[a-z0-9])?$/u)
);

const Name = Schema.Tuple([
  Schema.String.check(
    Schema.isPattern(/^[a-z0-9](?:[a-z0-9-]{0,14}[a-z0-9])?$/u)
  ),
  Label,
]);

const Subdomain = Schema.Array(Label).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(3)
);

const CaseMask = Schema.Array(Schema.Boolean).check(Schema.isMinLength(1));
const Octet = Schema.Int.check(Schema.isBetween({ maximum: 255, minimum: 0 }));
const Ipv4 = Schema.Tuple([Octet, Octet, Octet, Octet]);

const policyOf = (...entries: string[]) => ({
  allow: entries.map((entry) => Result.getOrThrow(parseHostPattern(entry))),
});

const hostOf = (input: string) => Result.getOrThrow(parseHost(input));

const bytesOf = (address: string) => {
  const parsed = NetAddress.ipFromStringUnsafe(address);

  return NetAddress.isIpv4Address(parsed)
    ? NetAddress.ipv4ToOctets(parsed)
    : NetAddress.ipv6ToOctets(parsed);
};

const numberOf = (bytes: readonly number[]) =>
  bytes.reduce((before, byte) => before * 256n + BigInt(byte), 0n);

const addressAt = (range: string, part: number) => {
  const [first = "", last = ""] = range.split(" to ");
  const bytes = bytesOf(first);
  const start = numberOf(bytes);
  const size = numberOf(bytesOf(last)) - start + 1n;
  const value = start + (BigInt(part) * size) / 2n ** 32n;

  const found = Uint8Array.from(bytes, (_byte, index) =>
    Number((value / 256n ** BigInt(bytes.length - 1 - index)) % 256n)
  );

  return NetAddress.formatIp(
    found.length === 4
      ? NetAddress.ipv4FromBytesUnsafe(found)
      : NetAddress.ipv6FromBytesUnsafe(found)
  );
};

const spellings = {
  mapped: (address: string) => `::ffff:${address}`,
  nat64: (address: string) => `64:ff9b::${address}`,
  plain: (address: string) => address,
};

const withCase = (text: string, mask: readonly boolean[]) =>
  Array.from(text, (character, index) =>
    mask[index % mask.length] === true ? character.toUpperCase() : character
  ).join("");

describe("allow-list entries", () => {
  it.prop(
    "a name allows only itself, and a wildcard only subdomains of any depth, in any case and with a trailing dot",
    [
      Name,
      Subdomain,
      CaseMask,
      Schema.Literals(["itself", "subdomain", "longer label"]),
      Schema.Boolean,
      Schema.Literals(["", "."]),
    ],
    ([labels, subdomain, mask, relation, wildcard, end]) => {
      const name = labels.join(".");
      const entry = wildcard ? `*.${name}` : name;

      const host = {
        itself: name,
        "longer label": `${subdomain.join(".")}${name}`,
        subdomain: `${subdomain.join(".")}.${name}`,
      }[relation];

      return (
        allowsHost(
          policyOf(withCase(entry, mask)),
          hostOf(withCase(host, mask.toReversed()) + end)
        ) ===
        (relation === (wildcard ? "subdomain" : "itself"))
      );
    }
  );

  it.prop(
    "a wildcard cannot be written over an IPv4 address",
    [Ipv4],
    ([octets]) =>
      Result.isFailure(parseHostPattern(`*.${octets.join(".")}`)) &&
      Result.isFailure(parseHostPattern(`*.${octets.slice(1).join(".")}`))
  );

  it.prop(
    "an address entry matches that address, also written as IPv4-mapped IPv6",
    [Ipv4, Ipv4],
    ([listed, other]) => {
      const policy = policyOf(listed.join("."));

      return (
        allowsHost(policy, hostOf(listed.join("."))) &&
        allowsHost(policy, hostOf(`[::ffff:${listed.join(".")}]`)) &&
        allowsHost(policy, hostOf(other.join("."))) ===
          (listed.join(".") === other.join("."))
      );
    }
  );

  it.prop(
    "a listed address is allowed even when it is not public, in every spelling",
    [Octet, Octet, Octet, Schema.Literals(["mapped", "nat64", "plain"])],
    ([second, third, fourth, spelling]) => {
      const listed = `10.${second}.${third}.${fourth}`;

      const address = NetAddress.ipFromStringUnsafe(
        spellings[spelling](listed)
      );

      return (
        allowsAddress(policyOf(listed), address) &&
        !allowsAddress(policyOf("*.example.com"), address)
      );
    }
  );

  it.each([
    "",
    "*",
    "*.",
    ".",
    "**.example.com",
    "api.*.example.com",
    "*example.com",
    "example.com:443",
    "300.1.1.1",
    "[::1",
    "*.[::1]",
  ])("refuses the entry %j", (entry) => {
    expect(Result.isFailure(parseHostPattern(entry))).toBeTruthy();
  });
});

describe('allow: "all"', () => {
  it.prop(
    "allows every public address and no other one, as a destination and as what a name resolves to, in every spelling",
    [
      Schema.Literals([...specialPurpose, ...between]),
      Schema.Int.check(Schema.isBetween({ maximum: 2 ** 32 - 1, minimum: 0 })),
      Schema.Literals(["mapped", "nat64", "plain"]),
    ],
    ([range, part, spelling]) => {
      const address = addressAt(range, part);

      const spelled = address.includes(":")
        ? address
        : spellings[spelling](address);

      const isPublic = between.includes(range);

      return (
        allowsHost({ allow: "all" }, hostOf(spelled)) === isPublic &&
        allowsAddress(
          { allow: "all" },
          NetAddress.ipFromStringUnsafe(spelled)
        ) === isPublic
      );
    },
    { arbitrary: { runs: 1000 } }
  );

  it.prop("allows every name", [Name], ([labels]) =>
    allowsHost({ allow: "all" }, hostOf(labels.join(".")))
  );

  it.each(["0x7f.1", "127.1", "2130706433", "0177.0.0.1", "[fe80::1%25en0]"])(
    "takes %j neither as a name nor as an address",
    (input) => {
      expect(Result.isFailure(parseHost(input))).toBeTruthy();
    }
  );
});

describe("the tool bridges of a sandbox", () => {
  it.each([
    { destination: "127.0.0.1:4000", isOpen: true },
    { destination: "[::ffff:127.0.0.1]:4000", isOpen: true },
    { destination: "127.0.0.1:4001", isOpen: false },
    { destination: "127.0.0.2:4000", isOpen: false },
    { destination: "10.0.0.1:4000", isOpen: false },
    { destination: "localhost:4000", isOpen: false },
  ])(
    "open their own port on 127.0.0.1 and nothing else ($destination: $isOpen)",
    ({ destination, isOpen }) => {
      expect(
        allowsBridge(
          { allow: [], bridgePorts: () => [4000] },
          Result.getOrThrow(parseHostPort(destination))
        )
      ).toBe(isOpen);
    }
  );
});

describe("the hosts of a harness adapter", () => {
  const adapters = [
    { adapter: "claude-code", added: hosts.claudeCode },
    { adapter: "codex", added: hosts.codex },
    { adapter: "grok-build", added: hosts.grokBuild },
  ] as const;

  it.each(adapters)(
    "cannot be changed through the exported $adapter list",
    ({ adapter, added: list }) => {
      const [original] = list;

      try {
        Reflect.set(list, 0, "other.test");

        const allow = withModelHosts([], Option.some(adapter));

        expect(allowsHost({ allow }, hostOf("other.test"))).toBeFalsy();
        expect(allowsHost({ allow }, hostOf(original))).toBeTruthy();
      } finally {
        Reflect.set(list, 0, original);
      }
    }
  );

  it("have entries that the allow-list takes", () => {
    const entries = Object.values(hosts).flat();

    expect(
      entries.filter((entry) => Result.isFailure(parseHostPattern(entry)))
    ).toStrictEqual([]);
  });

  it.each(adapters)(
    "add those of $adapter to the list, and nothing to all or without an adapter",
    ({ adapter, added }) => {
      const { allow } = policyOf("example.com");

      expect(withModelHosts(allow, Option.some(adapter))).toStrictEqual(
        policyOf("example.com", ...added).allow
      );

      expect(withModelHosts("all", Option.some(adapter))).toBe("all");

      expect(withModelHosts(allow, Option.none())).toBe(allow);
    }
  );
});
