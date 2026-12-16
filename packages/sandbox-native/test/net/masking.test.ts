import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Dns from "effect/net/Dns";
import * as Host from "effect/net/Host";
import * as Result from "effect/Result";
import type * as Scope from "effect/Scope";

import { Authority } from "../../src/net/authority.ts";
import { makeMasks } from "../../src/net/masks.ts";
import { makeSharedProxy } from "../../src/net/sharedProxy.ts";
import { httpsRequest, openTunnel, tlsServer } from "./masking.test-utils.ts";
import {
  exchange,
  policyOf,
  recordingServer,
} from "./sharedProxy.test-utils.ts";

const value = "real-value";

const nameOf = (host: string) =>
  Result.getOrThrow(Host.domainNameFromString(host));

const masked = nameOf("masked.test");

const other = nameOf("other.test");

const run = async <A, E>(
  program: Effect.Effect<A, E, Authority | Scope.Scope>
) =>
  await Effect.runPromise(
    program.pipe(Effect.scoped, Effect.provide(Authority.layer))
  );

const sandboxWith = Effect.fnUntraced(function* attachSandbox(
  upstreamAuthority: string,
  secret: string
) {
  const authority = yield* Authority;
  const masks = makeMasks({ API_KEY: [masked] });

  const proxy = yield* makeSharedProxy({
    limits: { headTimeout: "1 second" },
    resolver: Effect.succeed(
      Result.getOrThrow(
        Dns.makeStatic({
          hosts: { [masked]: ["127.0.0.1"], [other]: ["127.0.0.1"] },
        })
      )
    ),
    upstreamAuthority,
  });

  const { address } = yield* proxy.attach(
    {
      ...policyOf("127.0.0.1", masked, other),
      masking: { identityOf: authority.identityOf, masks },
    },
    { _tag: "Tcp" }
  );

  const { API_KEY = "" } = yield* Effect.fromResult(
    masks.hide({ API_KEY: secret })
  );

  return {
    ca: yield* authority.certificate,
    placeholder: API_KEY,
    address,
  };
});

const post = (placeholder: string, path = "/v1") =>
  [
    `POST ${path} HTTP/1.1`,
    "Host: somewhere.else",
    `X-Api-Key: ${placeholder}`,
    `X-Request-Id: ${placeholder}`,
    `Content-Length: ${placeholder.length}`,
    "",
    placeholder,
  ].join("\r\n");

describe("a proxy with masked secrets", () => {
  it("ends TLS for a listed host and swaps the placeholder in the credential header alone", async () => {
    const { answer, placeholder, port, received } = await run(
      Effect.gen(function* callMaskedHost() {
        const upstream = yield* tlsServer(masked);

        const {
          address,
          ca,
          placeholder: hidden,
        } = yield* sandboxWith(upstream.certificate, value);

        return {
          answer: yield* httpsRequest(address, {
            host: masked,
            port: upstream.port,
            request: post(hidden, `/v1?q=${hidden}`),
            ca,
          }),
          placeholder: hidden,
          port: upstream.port,
          received: yield* upstream.received,
        };
      })
    );

    expect(answer).toMatch(/^HTTP\/1\.1 200 OK\r\n/u);
    expect(answer.split("\r\n\r\n")[1]).toBe(`/v1?q=${placeholder}`);

    expect(received).toStrictEqual([
      [
        `POST /v1?q=${placeholder} HTTP/1.1`,
        `Host: ${masked}:${port}`,
        `X-Api-Key: ${value}`,
        `X-Request-Id: ${placeholder}`,
        `Content-Length: ${placeholder.length}`,
        "Connection: close",
        "",
        placeholder,
      ].join("\r\n"),
    ]);
  });

  it("tunnels to every other allowed host without ending TLS, so the placeholder stays", async () => {
    const { answer, placeholder, received } = await run(
      Effect.gen(function* callOtherHost() {
        const upstream = yield* tlsServer(other);

        const { address, placeholder: hidden } = yield* sandboxWith(
          upstream.certificate,
          value
        );

        const request = post(hidden);

        return {
          answer: yield* httpsRequest(address, {
            ca: upstream.certificate,
            host: other,
            port: upstream.port,
            request,
          }),
          placeholder: hidden,
          received: yield* upstream.received,
        };
      })
    );

    expect(answer).toContain("200 OK");
    expect(received).toStrictEqual([post(placeholder)]);
  });

  it("leaves the placeholder in a plain HTTP request to a listed host", async () => {
    const { placeholder, received } = await run(
      Effect.gen(function* callPlainHttp() {
        const upstream = yield* recordingServer(
          "HTTP/1.1 204 No Content\r\n\r\n"
        );

        const { address, placeholder: hidden } = yield* sandboxWith("", value);

        yield* upstream.answer;

        yield* exchange(
          address,
          `GET http://${masked}:${upstream.port}/ HTTP/1.1\r\nX-Api-Key: ${hidden}\r\n\r\n`
        );

        return { placeholder: hidden, received: yield* upstream.received };
      })
    );

    expect(received).toContain(`X-Api-Key: ${placeholder}`);
    expect(received).not.toContain(value);
  });

  it.each([
    {
      certifiedFor: other,
      name: "has a certificate for another name",
      trusted: true,
    },
    {
      certifiedFor: masked,
      name: "has a certificate of an unknown authority",
      trusted: false,
    },
  ])(
    "answers 502 and sends nothing to a server that $name",
    async ({ certifiedFor, trusted }) => {
      const { answer, received } = await run(
        Effect.gen(function* callImpostor() {
          const upstream = yield* tlsServer(certifiedFor);

          const unrelated = yield* Authority.pipe(
            Effect.flatMap(({ certificate }) => certificate),
            Effect.provide(Authority.layer, { local: true })
          );

          const { address, ca, placeholder } = yield* sandboxWith(
            trusted ? upstream.certificate : unrelated,
            value
          );

          return {
            answer: yield* httpsRequest(address, {
              host: masked,
              port: upstream.port,
              request: post(placeholder),
              ca,
            }),
            received: yield* upstream.received,
          };
        })
      );

      expect(answer).toMatch(/^HTTP\/1\.1 502 Bad Gateway\r\n/u);
      expect(answer).not.toContain(value);
      expect(received).toStrictEqual([]);
    }
  );

  it("keeps a placeholder of another sandbox on the same proxy", async () => {
    const { foreign, received } = await run(
      Effect.gen(function* callWithForeignPlaceholder() {
        const upstream = yield* tlsServer(masked);
        const first = yield* sandboxWith(upstream.certificate, value);
        const second = yield* sandboxWith(upstream.certificate, "second");

        yield* httpsRequest(first.address, {
          ca: first.ca,
          host: masked,
          port: upstream.port,
          request: post(second.placeholder),
        });

        return {
          foreign: second.placeholder,
          received: yield* upstream.received,
        };
      })
    );

    expect(received).toHaveLength(1);
    expect(received[0]).toContain(`X-Api-Key: ${foreign}`);
  });

  it.each([
    {
      name: "another CONNECT",
      request: "CONNECT other.test:443 HTTP/1.1\r\n\r\n",
    },
    {
      name: "an absolute URI",
      request: "GET https://other.test/ HTTP/1.1\r\n\r\n",
    },
    { name: "a fragment", request: "GET /#part HTTP/1.1\r\n\r\n" },
  ])("answers 400 to $name inside the tunnel", async ({ request }) => {
    const answer = await run(
      Effect.gen(function* sendMalformed() {
        const { address, ca } = yield* sandboxWith("", value);

        return yield* httpsRequest(address, {
          host: masked,
          port: 443,
          request,
          ca,
        });
      })
    );

    expect(answer).toMatch(/^HTTP\/1\.1 400 Bad Request\r\n/u);
  });

  it("answers 400 to a client that starts TLS before the proxy answered CONNECT", async () => {
    const status = await run(
      Effect.gen(function* startEarly() {
        const { address } = yield* sandboxWith("", value);

        return (yield* openTunnel(address, `${masked}:443`, "early")).status;
      })
    );

    expect(status).toBe(400);
  });

  it("closes a tunnel whose client never starts TLS", async () => {
    const { rest, status } = await run(
      Effect.gen(function* waitForever() {
        const { address } = yield* sandboxWith("", value);
        const tunnel = yield* openTunnel(address, `${masked}:443`);

        return { rest: yield* tunnel.readAll, status: tunnel.status };
      })
    );

    expect({ rest, status }).toStrictEqual({ rest: "", status: 200 });
  });
});
