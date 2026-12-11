import * as NetAddress from "effect/net/NetAddress";
import * as Result from "effect/Result";

import type { BodyFraming } from "./body.ts";
import { parseHost } from "./host.ts";
import type { RequestHost } from "./host.ts";
import { Refusal } from "./refusal.ts";

/** Where a request wants to go. */
export interface Destination {
  readonly host: RequestHost;
  readonly port: number;
}

type Headers = readonly (readonly [name: string, value: string])[];

/**
 * A request the proxy accepts: a `CONNECT` tunnel, or a plain HTTP request
 * with an absolute `http://` URI that the proxy forwards.
 */
export type ProxyRequest =
  | { readonly _tag: "Connect"; readonly destination: Destination }
  | {
      readonly _tag: "Forward";
      readonly body: BodyFraming;
      readonly destination: Destination;
      readonly headers: readonly (readonly [name: string, value: string])[];
      readonly method: string;
      readonly path: string;
      readonly version: string;
    };

const requestLine =
  /^(?<method>[!#$%&'*+.^_`|~0-9A-Za-z-]+) (?<target>[^\s]+) (?<version>HTTP\/1\.[01])$/u;

const tokenPattern = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;

const absoluteHttp = /^http:\/\//iu;

const hopByHop = new Set([
  "connection",
  "host",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "upgrade",
]);

const framing = new Set(["content-length", "transfer-encoding"]);

const badRequest = (reason: string) =>
  Result.fail(new Refusal({ reason, status: 400 }));

type Parsed<A> = Result.Result<A, Refusal>;

const parsePort: (text: string) => Parsed<number> = (text) => {
  const port = Number(text);

  return /^\d{1,5}$/u.test(text) && port >= 1 && port <= 65_535
    ? Result.succeed(port)
    : badRequest(`Invalid port: ${text}`);
};

const splitAuthority = (authority: string) => {
  if (authority.startsWith("[")) {
    const end = authority.indexOf("]") + 1;

    return { host: authority.slice(0, end), port: authority.slice(end + 1) };
  }

  const colon = authority.lastIndexOf(":");

  return colon === -1
    ? { host: authority, port: "" }
    : { host: authority.slice(0, colon), port: authority.slice(colon + 1) };
};

const parseAuthority: (
  authority: string,
  defaultPort?: number
) => Parsed<Destination> = (authority, defaultPort) => {
  const { host, port } = splitAuthority(authority);

  if (authority.includes("@")) {
    return badRequest("User information in the URI is not supported");
  }

  if (/^\[[^\]]*\][^:]/u.test(authority)) {
    return badRequest(`Only a port can follow an IPv6 address: ${authority}`);
  }

  if (!host.startsWith("[") && host.includes(":")) {
    return badRequest(`IPv6 addresses need brackets: ${authority}`);
  }

  const parsedPort: Parsed<number> =
    port === "" && defaultPort !== undefined
      ? Result.succeed(defaultPort)
      : parsePort(port);

  return parsedPort.pipe(
    Result.flatMap((portNumber) =>
      Result.match(parseHost(host), {
        onFailure: ({ reason }) =>
          badRequest(`Invalid host ${host}: ${reason}`),
        onSuccess: (parsedHost) =>
          Result.succeed<Destination>({ host: parsedHost, port: portNumber }),
      })
    )
  );
};

const isFieldValue = (value: string) => {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.codePointAt(index) ?? 0;

    if (code !== 9 && (code < 32 || code === 127)) {
      return false;
    }
  }

  return true;
};

const isWhitespace = (character: string | undefined) =>
  character === " " || character === "\t";

const trimWhitespace = (value: string) => {
  let start = 0;
  let end = value.length;

  while (start < end && isWhitespace(value[start])) {
    start += 1;
  }

  while (end > start && isWhitespace(value[end - 1])) {
    end -= 1;
  }

  return value.slice(start, end);
};

const parseHeaders: (lines: readonly string[]) => Parsed<Headers> = (lines) => {
  const headers: (readonly [name: string, value: string])[] = [];

  for (const line of lines) {
    const colon = line.indexOf(":");
    const name = line.slice(0, colon);
    const value = line.slice(colon + 1);

    if (colon === -1 || !tokenPattern.test(name) || !isFieldValue(value)) {
      return badRequest(`Invalid header line: ${JSON.stringify(line)}`);
    }

    headers.push([name, trimWhitespace(value)]);
  }

  return Result.succeed(headers);
};

const listValues = (headers: Headers, name: string) =>
  headers
    .filter(([field]) => field.toLowerCase() === name)
    .flatMap(([, value]) => value.split(",").map((item) => item.trim()));

const parseBody: (headers: Headers, version: string) => Parsed<BodyFraming> = (
  headers,
  version
) => {
  const codings = listValues(headers, "transfer-encoding");
  const lengths = listValues(headers, "content-length");
  const [length = "0"] = lengths;

  if (codings.length > 0 && lengths.length > 0) {
    return badRequest(
      "A request cannot have both Transfer-Encoding and Content-Length"
    );
  }

  if (codings.length > 0) {
    return version === "HTTP/1.1" && codings.at(-1)?.toLowerCase() === "chunked"
      ? Result.succeed({ _tag: "Chunked" })
      : badRequest(`Unsupported Transfer-Encoding: ${codings.join(", ")}`);
  }

  return /^\d{1,15}$/u.test(length) &&
    lengths.every((other) => other === length)
    ? Result.succeed({ _tag: "Length", length: Number(length) })
    : badRequest(`Invalid Content-Length: ${lengths.join(", ")}`);
};

const parseForward: (
  method: string,
  target: string,
  version: string,
  headers: Headers
) => Parsed<ProxyRequest> = (method, target, version, headers) => {
  if (!absoluteHttp.test(target)) {
    return badRequest(
      "Send an absolute http:// URI, or use CONNECT for a tunnel"
    );
  }

  if (target.includes("#")) {
    return badRequest("A request URI cannot contain a fragment");
  }

  const rest = target.slice("http://".length);
  const pathStart = rest.search(/[/?]/u);
  const authority = pathStart === -1 ? rest : rest.slice(0, pathStart);
  const path = pathStart === -1 ? "" : rest.slice(pathStart);

  return Result.all({
    body: parseBody(headers, version),
    destination: parseAuthority(authority, 80),
  }).pipe(
    Result.map(
      ({ body, destination }) =>
        ({
          _tag: "Forward",
          path: path.startsWith("/") ? path : `/${path}`,
          body,
          destination,
          headers,
          method,
          version,
        }) as const
    )
  );
};

/**
 * Parses a request head, the bytes before the empty line, read as Latin-1.
 * Lines end in CRLF. Obsolete line folding and malformed headers are refused,
 * so that the head the proxy forwards is the head it checked.
 *
 * @param head - The request line and the header lines.
 * @returns The request, or a 400 refusal that says why it is invalid.
 */
export const parseRequestHead: (
  head: string
) => Result.Result<ProxyRequest, Refusal> = (head) => {
  const [line = "", ...headerLines] = head.split("\r\n");
  const parsed = requestLine.exec(line)?.groups;

  if (!parsed) {
    return badRequest(`Invalid request line: ${JSON.stringify(line)}`);
  }

  const { method = "", target = "", version = "" } = parsed;

  return parseHeaders(headerLines).pipe(
    Result.flatMap((headers) =>
      method === "CONNECT"
        ? parseAuthority(target).pipe(
            Result.map(
              (destination) => ({ _tag: "Connect", destination }) as const
            )
          )
        : parseForward(method, target, version, headers)
    )
  );
};

/**
 * Formats a destination as a URI authority, such as `example.com:8080` or
 * `[::1]:80`.
 *
 * @param destination - The host and port.
 * @param defaultPort - A port to leave out.
 * @returns The authority.
 */
export const formatAuthority = (
  { host, port }: Destination,
  defaultPort?: number
) => {
  const name =
    host._tag === "Name" ? host.name : NetAddress.formatUrlHost(host.address);

  return port === defaultPort ? name : `${name}:${port}`;
};

/**
 * Formats the head that the proxy sends to the destination of a plain HTTP
 * request: the path in origin form, the `Host` header from the URI, no
 * hop-by-hop headers, and `Connection: close`, so that one connection carries
 * one request.
 *
 * @param request - A request to forward.
 * @returns The head, with the empty line that ends it.
 */
export const forwardHead = (
  request: Extract<ProxyRequest, { readonly _tag: "Forward" }>
) => {
  const connectionTokens = new Set(
    request.headers
      .filter(([name]) => name.toLowerCase() === "connection")
      .flatMap(([, value]) =>
        value.split(",").map((token) => token.trim().toLowerCase())
      )
      .filter((token) => !framing.has(token))
  );

  const headers = request.headers.filter(([name]) => {
    const lower = name.toLowerCase();

    return !hopByHop.has(lower) && !connectionTokens.has(lower);
  });

  return [
    `${request.method} ${request.path} ${request.version}`,
    `Host: ${formatAuthority(request.destination, 80)}`,
    ...headers.map(([name, value]) => `${name}: ${value}`),
    "Connection: close",
    "",
    "",
  ].join("\r\n");
};
