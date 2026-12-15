import { describe, expect, it } from "@effect/vitest";
import * as NetAddress from "effect/net/NetAddress";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { parseHost } from "../../src/host.ts";
import {
  allowsAddress,
  allowsHost,
  parseHostPattern,
} from "../../src/policy.ts";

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
    "an exact name matches itself in any case and with a trailing dot",
    [Name, CaseMask],
    ([labels, mask]) => {
      const name = labels.join(".");

      return (
        allowsHost(policyOf(name), hostOf(withCase(name, mask))) &&
        allowsHost(policyOf(withCase(name, mask)), hostOf(`${name}.`))
      );
    }
  );

  it.prop(
    "an exact name matches none of its subdomains",
    [Name, Subdomain],
    ([labels, subdomain]) => {
      const name = labels.join(".");

      return !allowsHost(
        policyOf(name),
        hostOf(`${subdomain.join(".")}.${name}`)
      );
    }
  );

  it.prop(
    "a wildcard matches subdomains of any depth but not its parent",
    [Name, Subdomain],
    ([labels, subdomain]) => {
      const parent = labels.join(".");
      const policy = policyOf(`*.${parent}`);

      return (
        allowsHost(policy, hostOf(`${subdomain.join(".")}.${parent}`)) &&
        !allowsHost(policy, hostOf(parent))
      );
    }
  );

  it.prop(
    "a wildcard matches only on a label boundary",
    [Name, Label],
    ([labels, prefix]) => {
      const parent = labels.join(".");

      return !allowsHost(policyOf(`*.${parent}`), hostOf(`${prefix}${parent}`));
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
    "a..example.com",
    "-a.example.com",
    "example.123",
    "0x7f.1",
    "127.1",
    "300.1.1.1",
    "[::1",
    "*.[::1]",
  ])("refuses the entry %j", (entry) => {
    expect(Result.isFailure(parseHostPattern(entry))).toBeTruthy();
  });
});
