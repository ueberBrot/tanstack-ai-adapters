import * as NetAddress from "effect/net/NetAddress";

import type { Destination, ForwardRequest } from "./request.ts";

type Headers = ForwardRequest["headers"];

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

export const formatAuthority = (
  { host, port }: Destination,
  defaultPort?: number
) => {
  const name =
    host._tag === "Name" ? host.name : NetAddress.formatUrlHost(host.address);

  return port === defaultPort ? name : `${name}:${port}`;
};

const connectionTokensOf = (headers: Headers) =>
  new Set(
    headers
      .filter(([name]) => name.toLowerCase() === "connection")
      .flatMap(([, value]) =>
        value.split(",").map((token) => token.trim().toLowerCase())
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

export const forwardHead = (request: ForwardRequest) => {
  const endToEnd = isEndToEnd(request.headers);

  const headers = request.headers.filter(([name]) => endToEnd(name));

  return [
    `${request.method} ${request.path} ${request.version}`,
    `Host: ${formatAuthority(request.destination, request.encrypted ? 443 : 80)}`,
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
    : ([line.slice(0, colon).trim(), line.slice(colon + 1).trim()] as const);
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
