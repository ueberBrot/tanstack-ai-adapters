import { describe, expect, it } from "@effect/vitest";
import * as NetAddress from "effect/net/NetAddress";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { parseHost } from "../../src/net/host.ts";
import {
  allowsAddress,
  allowsHost,
  parseHostPattern,
} from "../../src/net/policy.ts";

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
    "a listed address is allowed even when it is not public",
    [Octet, Octet, Octet],
    ([second, third, fourth]) => {
      const address = NetAddress.ipFromStringUnsafe(
        `10.${second}.${third}.${fourth}`
      );

      return (
        allowsAddress(policyOf(NetAddress.formatIp(address)), address) &&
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
