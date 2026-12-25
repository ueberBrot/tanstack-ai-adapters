import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Bytes from "effect/Bytes";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import { formatHostPort } from "effect/net/Host";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { Framings } from "../../../src/net/http/body.ts";
import {
  clientResponseHead,
  forwardHead,
  parseRequestHead,
} from "../../../src/net/http/request.ts";
import { encodeLatin1, readHead } from "../../../src/net/http/stream.ts";

const Octet = Schema.Int.check(Schema.isBetween({ maximum: 255, minimum: 0 }));

const Segment = Schema.Int.check(
  Schema.isBetween({ maximum: 0xff_ff, minimum: 0 })
);

const DomainName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9](?:[a-z0-9-]{0,14}[a-z0-9])?\.[a-z]{2,8}$/u)
);

const Host = Schema.Union([
  Schema.Tuple([DomainName]),
  Schema.Tuple([Octet, Octet, Octet, Octet]),
  Schema.Tuple([
    Segment,
    Segment,
    Segment,
    Segment,
    Segment,
    Segment,
    Segment,
    Segment,
  ]),
]);

const Port = Schema.Int.check(
  Schema.isBetween({ maximum: 65_535, minimum: 1 })
);

const Token = Schema.String.check(
  Schema.isPattern(/^[A-Za-z][A-Za-z0-9-]{0,15}$/u)
);

const Path = Schema.String.check(
  Schema.isPattern(/^(?:\/[\w.~/-]{0,20})?(?:\?[\w=&]{0,20})?$/u)
);

const hopByHop = [
  "Connection",
  "Host",
  "Keep-Alive",
  "PROXY-AUTHENTICATE",
  "Proxy-Authorization",
  "proxy-connection",
  "TE",
  "Upgrade",
  "X-Hop",
] as const;

const Spaces = Schema.String.check(Schema.isPattern(/^[ \t]{0,2}$/u));

const Headers = Schema.Array(
  Schema.Struct({
    after: Spaces,
    before: Spaces,
    name: Schema.Union([Token, Schema.Literals(hopByHop)]),
    value: Schema.String.check(
      Schema.isPattern(/^(?:[!-+\--~](?:[ -+\--~]{0,30}[!-+\--~])?)?$/u)
    ),
  })
).check(Schema.isMaxLength(6));

const framings = {
  chunked: {
    body: Framings.Chunked(),
    headers: ["Transfer-Encoding: gzip, Chunked"],
  },
  length: {
    body: Framings.Length({ length: 5 }),
    headers: ["Content-Length: 5", "Content-Length: 5, 5"],
  },
  none: { body: Framings.Length({ length: 0 }), headers: [] },
} as const;

const textOf = (host: typeof Host.Type) => {
  if (host.length < 8) {
    return host.join(".");
  }

  const address = host.map((segment) => segment.toString(16)).join(":");

  return `[${NetAddress.formatIp(NetAddress.ipFromStringUnsafe(address))}]`;
};

const connectionHeader =
  "Connection: close, X-Hop, Content-Length, Transfer-Encoding";

const endToEnd = (headers: typeof Headers.Type) => {
  const listed = headers
    .filter(({ name }) => name.toLowerCase() === "connection")
    .flatMap(({ value }) => value.split(","));

  const dropped = new Set(
    [...hopByHop, "close", ...listed].map((name) => name.trim().toLowerCase())
  );

  return headers.filter(({ name }) => !dropped.has(name.toLowerCase()));
};

const lineOf = ({
  after,
  before,
  name,
  value,
}: (typeof Headers.Type)[number]) => `${name}:${before}${value}${after}`;

const statusOf = (head: string) =>
  Result.getFailure(parseRequestHead(head)).pipe(
    Option.map(({ status }) => status)
  );

describe("request and response heads", () => {
  it.effect.prop(
    "takes a head and the bytes after it out of any pieces, and refuses a head above the limit",
    [
      Schema.Array(Schema.Literals(["\r", "\n", "\r\n", "a", "\u00FF"])),
      Schema.Array(Schema.Literals(["\r\n\r\n", "\r\n", "b"])),
      Schema.Array(
        Schema.Int.check(Schema.isBetween({ maximum: 40, minimum: 0 }))
      ),
      Schema.Literals(["fits", "too long", "too long and endless"]),
    ],
    ([start, end, cuts, size]) =>
      Effect.gen(function* splitHead() {
        const text = `${start.join("")}x\r\n\r\n${end.join("")}`;
        const length = text.indexOf("\r\n\r\n");
        const endless = size === "too long and endless";
        const bytes = encodeLatin1(endless ? text.slice(0, length) : text);

        const ends = Arr.sort([...cuts, bytes.length], Order.Number);

        const [received = bytes, ...pieces] = ends.map((to, index) =>
          bytes.slice(ends[index - 1] ?? 0, to)
        );

        const refused =
          size !== "fits" &&
          (endless ? pieces.length > 0 : received.length < length + 4);

        const read = yield* readHead(
          Effect.suspend(() =>
            Option.match(Option.fromUndefinedOr(pieces.shift()), {
              onNone: () => Cause.done(),
              onSome: (piece) => Effect.succeed(Arr.of(piece)),
            })
          ),
          size === "fits" ? length + 3 : length - 1,
          received
        ).pipe(
          Effect.map(
            Option.map(({ head, rest }) => [
              encodeLatin1(head),
              Bytes.concat([rest, ...pieces]),
            ])
          ),
          Effect.catchTag("Refusal", () => Effect.succeed("refused"))
        );

        const whole = endless
          ? Option.none()
          : Option.some([bytes.slice(0, length), bytes.slice(length + 4)]);

        return Equal.equals(read, refused ? "refused" : whole);
      })
  );

  it.prop(
    "reads the destination of a CONNECT request",
    [Host, Port],
    ([host, port]) => {
      const authority = `${textOf(host)}:${port}`;

      const request = Result.getOrThrow(
        parseRequestHead(`CONNECT ${authority} HTTP/1.1\r\nHost: x`)
      );

      return (
        Predicate.isTagged(request, "Connect") &&
        formatHostPort(request.destination) === authority
      );
    }
  );

  it.prop(
    "forwards an absolute-form request to its origin with its framing and without hop-by-hop headers",
    [
      Schema.Struct({
        framing: Schema.Literals(["chunked", "length", "none"]),
        headers: Headers,
        host: Host,
        method: Token,
        path: Path,
        port: Schema.Union([Port, Schema.Literals(["", 80])]),
        scheme: Schema.Literals(["http", "HTTP"]),
      }),
    ],
    ([{ framing, headers, host, method, path, port, scheme }]) => {
      const { body, headers: framingHeaders } = framings[framing];
      const name = textOf(host);
      const origin = `${name}:${port === "" ? 80 : port}`;
      const sentOrigin = port === "" ? name : origin;
      const sentPath = path.startsWith("/") ? path : `/${path}`;

      const request = Result.getOrThrow(
        parseRequestHead(
          [
            `${method} ${scheme}://${sentOrigin}${path} HTTP/1.1`,
            connectionHeader,
            ...framingHeaders,
            ...headers.map(lineOf),
          ].join("\r\n")
        )
      );

      if (!Predicate.isTagged(request, "Forward")) {
        return false;
      }

      const forwarded = [
        `${method} ${sentPath} HTTP/1.1`,
        `Host: ${origin.endsWith(":80") ? name : origin}`,
        ...framingHeaders,
        ...endToEnd(headers).map((header) => `${header.name}: ${header.value}`),
        "Connection: close",
        "",
        "",
      ].join("\r\n");

      return (
        forwardHead(request) === forwarded &&
        Equal.equals(request.body, body) &&
        formatHostPort(request.destination) === origin
      );
    }
  );

  it.prop(
    "gives the client a response without hop-by-hop headers, and an interim response as it is",
    [Headers],
    ([headers]) => {
      const fields = [connectionHeader, ...headers.map(lineOf)];
      const interim = ["HTTP/1.1 103 Early Hints", ...fields].join("\r\n");

      const relayed = [
        "HTTP/1.1 200 OK",
        ...endToEnd(headers).map(lineOf),
        "Connection: close",
        "",
        "",
      ].join("\r\n");

      return (
        Equal.equals(clientResponseHead(interim), {
          final: false,
          text: `${interim}\r\n\r\n`,
        }) &&
        Equal.equals(
          clientResponseHead(["HTTP/1.1 200 OK", ...fields].join("\r\n")),
          { final: true, text: relayed }
        )
      );
    }
  );

  it("takes only text in a header value", () => {
    const bytes = Array.from({ length: 256 }, (_, byte) =>
      String.fromCodePoint(byte)
    );

    expect(
      bytes.filter((byte) =>
        [byte, `a${byte}`].some((value) =>
          Result.isSuccess(
            parseRequestHead(`CONNECT example.com:443 HTTP/1.1\r\nX-A:${value}`)
          )
        )
      )
    ).toStrictEqual(bytes.filter((byte) => /[\t -~\u0080-\u00FF]/u.test(byte)));
  });

  it.each([
    { head: "GET / HTTP/1.1", name: "an origin-form target" },
    { head: "GET https://example.com/ HTTP/1.1", name: "an https URI" },
    { head: "GET http://user@example.com/ HTTP/1.1", name: "user information" },
    { head: "GET http://example.com/#top HTTP/1.1", name: "a fragment" },
    { head: "GET http://example.com/ HTTP/2.0", name: "another version" },
    {
      head: "GET http://example.com/ HTTP/1.1 x",
      name: "text after the version",
    },
    {
      head: " GET http://example.com/ HTTP/1.1",
      name: "a space before the method",
    },
    { head: "GET ftp://ab.example.com/ HTTP/1.1", name: "another scheme" },
    {
      head: "GET abcdefghttp://example.com/ HTTP/1.1",
      name: "text before the scheme",
    },
    { head: "CONNECT example.com HTTP/1.1", name: "CONNECT without a port" },
    { head: "CONNECT example.com:0 HTTP/1.1", name: "port 0" },
    { head: "CONNECT example.com:65536 HTTP/1.1", name: "a port above 65535" },
    { head: "CONNECT example.com:0x50 HTTP/1.1", name: "a hexadecimal port" },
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
      head: "GET http://example.com/ HTTP/1.1\r\nX-A",
      name: "a header line without a colon",
    },
    { head: "GET  http://example.com/ HTTP/1.1", name: "a double space" },
    {
      head: "POST http://example.com/ HTTP/1.1\r\nTransfer-Encoding: chunked\r\nContent-Length: 5",
      name: "both Transfer-Encoding and Content-Length",
    },
    {
      head: "POST http://example.com/ HTTP/1.1\r\nTransfer-Encoding: chunked, gzip",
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
      name: "a Content-Length with a sign",
    },
    {
      head: "POST http://example.com/ HTTP/1.1\r\nContent-Length: 5x",
      name: "a Content-Length with a letter",
    },
    {
      head: "POST http://example.com/ HTTP/1.1\r\nTransfer-Encoding: \u00A0chunked",
      name: "a Transfer-Encoding after a non-breaking space",
    },
    {
      head: "POST http://example.com/ HTTP/1.1\r\nTransfer-Encoding: gzip, chunked\u00A0",
      name: "a Transfer-Encoding before a non-breaking space",
    },
    {
      head: "POST http://example.com/ HTTP/1.1\r\nContent-Length: \u00A05",
      name: "a Content-Length after a non-breaking space",
    },
    {
      head: "POST http://example.com/ HTTP/1.1\r\nContent-Length: 5\u00A0",
      name: "a Content-Length before a non-breaking space",
    },
  ])("refuses $name with 400", ({ head }) => {
    expect(statusOf(head)).toStrictEqual(Option.some("BadRequest"));
  });
});
