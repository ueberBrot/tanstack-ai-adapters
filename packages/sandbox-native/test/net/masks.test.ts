import { describe, expect, it } from "@effect/vitest";
import * as Base64 from "effect/encoding/Base64";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { parseHost } from "../../src/net/host.ts";
import { makeMasks } from "../../src/net/masks.ts";
import { parseTunneledHead } from "../../src/net/request.ts";

const name = "API_KEY";

const nameOf = (host: string) => {
  const parsed = Result.getOrThrow(parseHost(host));

  if (parsed._tag === "Address") {
    throw new Error(`${host} is an address`);
  }

  return parsed.name;
};

const masksFor = (...hosts: string[]) =>
  makeMasks({ [name]: hosts.map(nameOf) });

const requestTo = (
  host: string,
  headers: readonly (readonly [string, string])[],
  path = "/"
) =>
  Result.getOrThrow(
    parseTunneledHead({ host: Result.getOrThrow(parseHost(host)), port: 443 })(
      [
        `GET ${path} HTTP/1.1`,
        ...headers.map((header) => header.join(": ")),
      ].join("\r\n")
    )
  );

const hiddenIn = (masks: ReturnType<typeof makeMasks>, value: string) =>
  Result.getOrThrow(masks.hide({ [name]: value }))[name] ?? "";

const Value = Schema.String.check(
  Schema.isPattern(/^[!-~](?:[ -~]{0,30}[!-~])?$/u)
);

const basic = (password: string) => {
  const credentials = `x-access-token:${password}`;

  return `Basic ${Base64.encode(credentials)}`;
};

const credentialHeaders = [
  "Authorization",
  "x-api-key",
  "X-Goog-Api-Key",
  "apikey",
  "PRIVATE-TOKEN",
  "X-Shopify-Access-Token",
];

const otherHeaders = [
  "Accept",
  "Cookie",
  "Idempotency-Key",
  "Referer",
  "User-Agent",
  "X-Request-Id",
  "X-Token-Count",
];

describe("the masks of a sandbox", () => {
  it("give a command the same placeholder for the same value, and another one in every sandbox", () => {
    const masks = masksFor("api.example.com");
    const placeholder = hiddenIn(masks, "real");

    expect(placeholder).toMatch(/^masked-[0-9a-f]{32}$/u);
    expect(hiddenIn(masks, "real")).toBe(placeholder);
    expect(hiddenIn(masks, "other")).not.toBe(placeholder);
    expect(hiddenIn(masksFor("api.example.com"), "real")).not.toBe(placeholder);
  });

  it.prop(
    "swap a placeholder in a credential header for the listed host alone",
    [Value, Schema.Literals(credentialHeaders)],
    ([value, header]) => {
      const masks = masksFor("api.example.com");
      const placeholder = `Bearer ${hiddenIn(masks, value)}`;

      const sent = [
        "api.example.com",
        "example.com",
        "api.example.com.evil.test",
      ].map(
        (host) =>
          masks.reveal(requestTo(host, [[header, placeholder]])).headers[0]?.[1]
      );

      return (
        sent.join("\n") ===
        [`Bearer ${value}`, placeholder, placeholder].join("\n")
      );
    }
  );

  it.prop(
    "swap a placeholder inside Basic credentials, as git sends a token",
    [Value],
    ([value]) => {
      const masks = masksFor("github.com");

      return (
        masks.reveal(
          requestTo("github.com", [
            ["authorization", basic(hiddenIn(masks, value))],
          ])
        ).headers[0]?.[1] === basic(value)
      );
    }
  );

  it.each(otherHeaders)(
    "leave a placeholder in the path and in %s, which a host may send back",
    (header) => {
      const masks = masksFor("api.example.com");
      const placeholder = hiddenIn(masks, "real");

      const request = requestTo(
        "api.example.com",
        [[header, placeholder]],
        `/search?q=${placeholder}`
      );

      expect(masks.reveal(request)).toStrictEqual(request);
    }
  );

  it("leave Basic credentials without a placeholder as they came", () => {
    const masks = masksFor("github.com");

    const request = requestTo("github.com", [
      ["Authorization", "Basic  dXNlcjpwYXNzd29yZA"],
      ["Authorization", "Basic %%%"],
    ]);

    expect(masks.reveal(request)).toStrictEqual(request);
  });

  it("pass every other variable and an empty value as they are", () => {
    const variables = { OTHER: "line\nbreak", [name]: "" };

    expect(masksFor("api.example.com").hide(variables)).toStrictEqual(
      Result.succeed(variables)
    );
  });

  it.each(["real\n", "real\r\nX-Other: 1", "geheĊim", "ümlaut"])(
    "refuse the value %j, which would not fit into a header, without repeating it",
    (value) => {
      const hidden = masksFor("api.example.com").hide({ [name]: value });

      const message = Result.match(hidden, {
        onFailure: (error) => error.message,
        onSuccess: (variables) => Record.keys(variables).join(" "),
      });

      expect(message).toContain(`the value of ${name} cannot go into`);
      expect(message).not.toContain(value);
    }
  );
});
