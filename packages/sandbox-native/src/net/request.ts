import * as Result from "effect/Result";

import type { BodyFraming } from "./body.ts";
import { parseHost } from "./host.ts";
import type { RequestHost } from "./host.ts";
import { Refusal } from "./refusal.ts";

export interface Destination {
  readonly host: RequestHost;
  readonly port: number;
}

export interface NamedDestination extends Destination {
  readonly host: Extract<RequestHost, { readonly _tag: "Name" }>;
}

export interface ForwardRequest {
  readonly _tag: "Forward";
  readonly body: BodyFraming;
  readonly destination: Destination;
  readonly encrypted: boolean;
  readonly headers: readonly (readonly [name: string, value: string])[];
  readonly method: string;
  readonly path: string;
  readonly version: string;
}

type Headers = ForwardRequest["headers"];

type ProxyRequest =
  | ForwardRequest
  | { readonly _tag: "Connect"; readonly destination: Destination };

const requestLine =
  /^(?<method>[!#$%&'*+.^_`|~0-9A-Za-z-]+) (?<target>[^\s]+) (?<version>HTTP\/1\.[01])$/u;

const tokenPattern = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;

const absoluteHttp = /^http:\/\//iu;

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

interface Head {
  readonly headers: Headers;
  readonly method: string;
  readonly target: string;
  readonly version: string;
}

const noFragment = "A request URI cannot contain a fragment";

const parseForward: (head: Head) => Parsed<ForwardRequest> = ({
  headers,
  method,
  target,
  version,
}) => {
  if (!absoluteHttp.test(target)) {
    return badRequest(
      "Send an absolute http:// URI, or use CONNECT for a tunnel"
    );
  }

  if (target.includes("#")) {
    return badRequest(noFragment);
  }

  const rest = target.replace(absoluteHttp, "");
  const pathStart = rest.search(/[/?]/u);
  const authority = pathStart === -1 ? rest : rest.slice(0, pathStart);
  const path = pathStart === -1 ? "" : rest.slice(pathStart);

  return Result.all({
    body: parseBody(headers, version),
    destination: parseAuthority(authority, 80),
  }).pipe(
    Result.map(({ body, destination }) => ({
      _tag: "Forward",
      encrypted: false,
      path: path.startsWith("/") ? path : `/${path}`,
      body,
      destination,
      headers,
      method,
      version,
    }))
  );
};

const parseHead: (head: string) => Parsed<Head> = (head) => {
  const [line = "", ...headerLines] = head.split("\r\n");
  const parsed = requestLine.exec(line)?.groups;

  if (!parsed) {
    return badRequest(`Invalid request line: ${JSON.stringify(line)}`);
  }

  const { method = "", target = "", version = "" } = parsed;

  return parseHeaders(headerLines).pipe(
    Result.map((headers) => ({ headers, method, target, version }))
  );
};

const parseConnect: (head: Head) => Parsed<ProxyRequest> = ({ target }) =>
  parseAuthority(target).pipe(
    Result.map((destination) => ({ _tag: "Connect", destination }))
  );

export const parseRequestHead = (head: string) =>
  parseHead(head).pipe(
    Result.flatMap((parsed) =>
      parsed.method === "CONNECT" ? parseConnect(parsed) : parseForward(parsed)
    )
  );

const parseOriginForm: (
  destination: Destination,
  head: Head
) => Parsed<ForwardRequest> = (
  destination,
  { headers, method, target, version }
) => {
  if (!target.startsWith("/")) {
    return badRequest("A request in a tunnel names a path, such as /v1");
  }

  if (target.includes("#")) {
    return badRequest(noFragment);
  }

  return parseBody(headers, version).pipe(
    Result.map((body) => ({
      _tag: "Forward",
      encrypted: true,
      path: target,
      body,
      destination,
      headers,
      method,
      version,
    }))
  );
};

export const parseTunneledHead = (destination: Destination) => (head: string) =>
  parseHead(head).pipe(
    Result.flatMap((parsed) => parseOriginForm(destination, parsed))
  );
