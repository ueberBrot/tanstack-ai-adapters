import * as Data from "effect/Data";
import * as Host from "effect/net/Host";
import * as NetAddress from "effect/net/NetAddress";
import * as Result from "effect/Result";

import { parseHostPort } from "../host.ts";
import { Framings } from "./body.ts";
import type { BodyFraming } from "./body.ts";
import { Refusal } from "./refusal.ts";

type Headers = readonly (readonly [name: string, value: string])[];

export type ProxyRequest =
  | { readonly _tag: "Connect"; readonly destination: Host.HostPort }
  | {
      readonly _tag: "Forward";
      readonly body: BodyFraming;
      readonly destination: Host.HostPort;
      readonly headers: readonly (readonly [name: string, value: string])[];
      readonly method: string;
      readonly path: string;
      readonly version: string;
    };

const { Connect, Forward } = Data.taggedEnum<ProxyRequest>();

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
  Result.fail(new Refusal({ reason, status: "BadRequest" }));

type Parsed<A> = Result.Result<A, Refusal>;

const parseDestination = (authority: string) =>
  parseHostPort(authority).pipe(
    Result.mapError(
      ({ reason }) =>
        new Refusal({
          reason: `Invalid destination ${authority}: ${reason}`,
          status: "BadRequest",
        })
    )
  );

const withHttpPort = (authority: string) =>
  /:\d+$/u.test(authority) ? authority : `${authority.replace(/:$/u, "")}:80`;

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

const parseHeader = (line: string) => {
  const colon = line.indexOf(":");
  const name = line.slice(0, colon);
  const value = line.slice(colon + 1);

  return colon === -1 || !tokenPattern.test(name) || !isFieldValue(value)
    ? badRequest(`Invalid header line: ${JSON.stringify(line)}`)
    : Result.succeed([name, trimWhitespace(value)] as const);
};

const parseHeaders = (lines: readonly string[]) =>
  Result.all(lines.map(parseHeader));

const listValues = (headers: Headers, name: string) =>
  headers
    .filter(([field]) => field.toLowerCase() === name)
    .flatMap(([, value]) => value.split(",").map(trimWhitespace));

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
      ? Result.succeed(Framings.Chunked())
      : badRequest(`Unsupported Transfer-Encoding: ${codings.join(", ")}`);
  }

  return /^\d{1,15}$/u.test(length) &&
    lengths.every((other) => other === length)
    ? Result.succeed(Framings.Length({ length: Number(length) }))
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

  const rest = target.replace(absoluteHttp, "");
  const pathStart = rest.search(/[/?]/u);
  const authority = pathStart === -1 ? rest : rest.slice(0, pathStart);
  const path = pathStart === -1 ? "" : rest.slice(pathStart);

  return Result.all({
    body: parseBody(headers, version),
    destination: parseDestination(withHttpPort(authority)),
  }).pipe(
    Result.map(({ body, destination }) =>
      Forward({
        path: path.startsWith("/") ? path : `/${path}`,
        body,
        destination,
        headers,
        method,
        version,
      })
    )
  );
};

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
        ? parseDestination(target).pipe(
            Result.map((destination) => Connect({ destination }))
          )
        : parseForward(method, target, version, headers)
    )
  );
};

const hostHeader = (destination: Host.HostPort) =>
  destination.port === 80
    ? NetAddress.formatUrlHostString(Host.formatHost(destination.host))
    : Host.formatHostPort(destination);

const connectionTokensOf = (headers: Headers) =>
  new Set(
    headers
      .filter(([name]) => name.toLowerCase() === "connection")
      .flatMap(([, value]) =>
        value.split(",").map((token) => trimWhitespace(token).toLowerCase())
      )
      .filter((token) => !framing.has(token))
  );

const isEndToEnd = (headers: Headers) => {
  const connectionTokens = connectionTokensOf(headers);

  return (name: string) => {
    const lower = name.toLowerCase();

    return !hopByHop.has(lower) && !connectionTokens.has(lower);
  };
};

export const forwardHead = (
  request: Extract<ProxyRequest, { readonly _tag: "Forward" }>
) => {
  const endToEnd = isEndToEnd(request.headers);

  const headers = request.headers.filter(([name]) => endToEnd(name));

  return [
    `${request.method} ${request.path} ${request.version}`,
    `Host: ${hostHeader(request.destination)}`,
    ...headers.map(([name, value]) => `${name}: ${value}`),
    "Connection: close",
    "",
    "",
  ].join("\r\n");
};

const interimStatusLine = /^HTTP\/1\.[01] 1\d\d(?: |$)/u;

const headerOf = (line: string) => {
  const colon = line.indexOf(":");

  return colon === -1
    ? ([line, ""] as const)
    : ([
        trimWhitespace(line.slice(0, colon)),
        trimWhitespace(line.slice(colon + 1)),
      ] as const);
};

export const clientResponseHead = (head: string) => {
  if (interimStatusLine.test(head)) {
    return { final: false, text: `${head}\r\n\r\n` };
  }

  const [statusLine = "", ...lines] = head.split("\r\n");
  const endToEnd = isEndToEnd(lines.map(headerOf));

  return {
    final: true,
    text: [
      statusLine,
      ...lines.filter((line) => endToEnd(headerOf(line)[0])),
      "Connection: close",
      "",
      "",
    ].join("\r\n"),
  };
};
