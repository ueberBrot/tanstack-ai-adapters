import { describe, expect, it } from "@effect/vitest";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { parseHost } from "../../src/host.ts";
import {
  formatAuthority,
  forwardHead,
  parseRequestHead,
} from "../../src/request.ts";

const Label = Schema.String.check(
  Schema.isPattern(/^[a-z](?:[a-z0-9-]{0,14}[a-z0-9])?$/u)
);

const Octet = Schema.Int.check(Schema.isBetween({ maximum: 255, minimum: 0 }));

const Segment = Schema.Int.check(
  Schema.isBetween({ maximum: 0xff_ff, minimum: 0 })
);

const Port = Schema.Int.check(
  Schema.isBetween({ maximum: 65_535, minimum: 1 })
);

const Token = Schema.String.check(
  Schema.isPattern(/^[A-Za-z][A-Za-z0-9-]{0,15}$/u)
);

const FieldValue = Schema.String.check(
  Schema.isPattern(/^[!-~](?:[ -~]{0,30}[!-~])?$/u)
);

const Path = Schema.String.check(
  Schema.isPattern(/^\/[\w.~/-]{0,20}(?:\?[\w=&]{0,20})?$/u)
);

const Headers = Schema.Array(Schema.Tuple([Token, FieldValue])).check(
  Schema.isMaxLength(5)
);

const hostKinds = [
  {
    host: Schema.Tuple([Label, Label]),
    name: "a domain name",
    render: (parts: readonly (number | string)[]) => parts.join("."),
  },
  {
    host: Schema.Tuple([Octet, Octet, Octet, Octet]),
    name: "an IPv4 address",
    render: (parts: readonly (number | string)[]) => parts.join("."),
  },
  {
    host: Schema.Tuple([
      Segment,
      Segment,
      Segment,
      Segment,
      Segment,
      Segment,
      Segment,
      Segment,
    ]),
    name: "an IPv6 address",
    render: (parts: readonly (number | string)[]) =>
      parts.map((part) => part.toString(16)).join(":"),
  },
];

const hopByHop = new Set([
  "connection",
  "host",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "upgrade",
  "x-hop",
]);

const destinationOf = (host: string, port: number) => ({
  host: Result.getOrThrow(parseHost(host)),
  port,
});

const statusOf = (head: string) =>
  Result.getFailure(parseRequestHead(head)).pipe(
    Option.map(({ status }) => status)
  );

describe("request heads", () => {
  for (const { host, name, render } of hostKinds) {
    it.prop(
      `parses CONNECT to ${name} back to the same destination`,
      [host, Port],
      ([parts, port]) => {
        const destination = destinationOf(render(parts), port);

        const request = Result.getOrThrow(
          parseRequestHead(
            `CONNECT ${formatAuthority(destination)} HTTP/1.1\r\nHost: x`
          )
        );

        return (
          request._tag === "Connect" &&
          request.destination.port === port &&
          Equal.equals(request.destination.host, destination.host)
        );
      }
    );
  }

  it.prop(
    "forwards an absolute-form request to its origin without hop-by-hop headers",
    [Schema.Tuple([Label, Label]), Port, Token, Path, Headers],
    ([labels, port, method, path, headers]) => {
      const destination = destinationOf(labels.join("."), port);

      const endToEnd = headers.filter(
        ([field]) => !hopByHop.has(field.toLowerCase())
      );

      const head = [
        `${method} http://${formatAuthority(destination)}${path} HTTP/1.1`,
        "Host: elsewhere.example",
        "Proxy-Authorization: Basic eA==",
        "Proxy-Connection: keep-alive",
        "Connection: keep-alive, X-Hop",
        "X-Hop: 1",
        ...endToEnd.map(([field, value]) => `${field}: ${value}`),
      ].join("\r\n");

      const request = Result.getOrThrow(parseRequestHead(head));

      return (
        request._tag === "Forward" &&
        forwardHead(request) ===
          [
            `${method} ${path} HTTP/1.1`,
            `Host: ${formatAuthority(destination, 80)}`,
            ...endToEnd.map(([field, value]) => `${field}: ${value}`),
            "Connection: close",
            "",
            "",
          ].join("\r\n")
      );
    }
  );

  it.each([
    { head: "GET / HTTP/1.1", name: "an origin-form target" },
    { head: "GET https://example.com/ HTTP/1.1", name: "an https URI" },
    { head: "GET http://user@example.com/ HTTP/1.1", name: "user information" },
    { head: "GET http://example.com/#top HTTP/1.1", name: "a fragment" },
    { head: "GET http://example.com/ HTTP/2.0", name: "another version" },
    { head: "CONNECT example.com HTTP/1.1", name: "CONNECT without a port" },
    { head: "CONNECT example.com:0 HTTP/1.1", name: "port 0" },
    { head: "CONNECT example.com:65536 HTTP/1.1", name: "a port above 65535" },
    { head: "CONNECT ::1:443 HTTP/1.1", name: "IPv6 without brackets" },
    {
      head: "CONNECT [::1]x443 HTTP/1.1",
      name: "a character other than a colon after the IPv6 bracket",
    },
    {
      head: "GET http://[::1]x/ HTTP/1.1",
      name: "a character other than a colon after the bracket of a URI",
    },
    { head: "CONNECT 127.1:443 HTTP/1.1", name: "IPv4 shorthand" },
    { head: "CONNECT 0x7f.1:443 HTTP/1.1", name: "a numeric last label" },
    {
      head: "GET http://example.com/ HTTP/1.1\r\nX-A: 1\r\n folded",
      name: "obsolete line folding",
    },
    {
      head: "GET http://example.com/ HTTP/1.1\r\nX A: 1",
      name: "a space in a header name",
    },
    {
      head: "GET http://example.com/ HTTP/1.1\r\nX-A: \u0001",
      name: "a control character in a header value",
    },
    {
      head: "GET http://example.com/ HTTP/1.1\r\nX-A: 1\nX-B: 2",
      name: "a bare line feed",
    },
    { head: "GET  http://example.com/ HTTP/1.1", name: "a double space" },
    {
      head: "POST http://example.com/ HTTP/1.1\r\nTransfer-Encoding: chunked\r\nContent-Length: 5",
      name: "both Transfer-Encoding and Content-Length",
    },
    {
      head: "POST http://example.com/ HTTP/1.1\r\nTransfer-Encoding: gzip",
      name: "a Transfer-Encoding that does not end in chunked",
    },
    {
      head: "POST http://example.com/ HTTP/1.0\r\nTransfer-Encoding: chunked",
      name: "a Transfer-Encoding in HTTP/1.0",
    },
    {
      head: "POST http://example.com/ HTTP/1.1\r\nContent-Length: 5\r\nContent-Length: 6",
      name: "two different Content-Length values",
    },
    {
      head: "POST http://example.com/ HTTP/1.1\r\nContent-Length: +5",
      name: "a Content-Length that is not a number",
    },
  ])("refuses $name with 400", ({ head }) => {
    expect(statusOf(head)).toStrictEqual(Option.some(400));
  });
});
