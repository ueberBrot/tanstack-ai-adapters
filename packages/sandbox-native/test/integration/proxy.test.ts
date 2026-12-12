import * as NodeDns from "@effect/platform-node-shared/NodeDns";
import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as NodeSocketServer from "@effect/platform-node-shared/NodeSocketServer";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import type * as NetAddress from "effect/net/NetAddress";
import * as Scope from "effect/Scope";

import { makeSharedProxy } from "../../src/proxy.ts";
import type { Listener } from "../../src/proxy.ts";
import {
  closedPort,
  connectRequest,
  echoServer,
  exchange,
  greetingServer,
  httpServer,
  openClient,
  policyOf,
  recordingServer,
  requestStatus,
} from "./proxy.test-utils.ts";

const tcp: Listener = { _tag: "Tcp" };

const portOf = (address: NetAddress.SocketAddress) =>
  address._tag === "UnixPathAddress" ? 0 : address.port;

const listenOn = (port: number) =>
  NodeSocketServer.make({ host: "127.0.0.1", port }).pipe(
    Effect.scoped,
    Effect.match({ onFailure: () => "refused", onSuccess: () => "taken" })
  );

const established = "HTTP/1.1 200 Connection Established\r\n\r\n";

const run = async <A, E>(
  program: Effect.Effect<A, E, FileSystem.FileSystem | Scope.Scope>
) =>
  await Effect.runPromise(
    program.pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer))
  );

describe("shared proxy", () => {
  it("tunnels an allowed CONNECT to its destination", async () => {
    const received = await run(
      Effect.gen(function* tunnelAllowedConnect() {
        const echo = yield* echoServer;
        const proxy = yield* makeSharedProxy();
        const channel = yield* proxy.attach(policyOf("127.0.0.1"), tcp);
        const client = yield* openClient(channel.address);

        yield* client.send(connectRequest(`127.0.0.1:${echo}`));

        yield* client.readHead;

        yield* client.send("ping");

        return yield* client.readUntil((text) => text.endsWith("ping"));
      })
    );

    expect(received).toBe(`${established}ping`);
  });

  it("forwards a plain HTTP request without proxy headers", async () => {
    const response =
      "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok";

    const { port, received, requestHead } = await run(
      Effect.gen(function* forwardPlainRequest() {
        const upstream = yield* httpServer(response);
        const proxy = yield* makeSharedProxy();
        const channel = yield* proxy.attach(policyOf("127.0.0.1"), tcp);

        const answer = yield* exchange(
          channel.address,
          [
            `GET http://127.0.0.1:${upstream.port}/path?q=1 HTTP/1.1`,
            "Host: elsewhere.example",
            "Proxy-Authorization: Basic eA==",
            "Proxy-Connection: keep-alive",
            "Accept: */*",
            "",
            "",
          ].join("\r\n")
        );

        return {
          port: upstream.port,
          received: answer,
          requestHead: yield* upstream.requestHead,
        };
      })
    );

    expect(received).toBe(response);

    expect(requestHead).toBe(
      [
        "GET /path?q=1 HTTP/1.1",
        `Host: 127.0.0.1:${port}`,
        "Accept: */*",
        "Connection: close",
      ].join("\r\n")
    );
  });

  it.each([
    {
      expected:
        "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
      name: "a keep-alive response",
      response:
        "HTTP/1.1 200 OK\r\nConnection: keep-alive, X-Hop\r\nKeep-Alive: timeout=5\r\nX-Hop: 1\r\nContent-Length: 2\r\n\r\nok",
    },
    {
      expected:
        "HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
      name: "an interim response before the final one",
      response:
        "HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: keep-alive\r\n\r\nok",
    },
  ])(
    "tells the client that the connection closes after $name",
    async ({ expected, response }) => {
      const received = await run(
        Effect.gen(function* forwardKeepAliveResponse() {
          const upstream = yield* httpServer(response);
          const proxy = yield* makeSharedProxy();
          const channel = yield* proxy.attach(policyOf("127.0.0.1"), tcp);

          return yield* exchange(
            channel.address,
            `GET http://127.0.0.1:${upstream.port}/ HTTP/1.1\r\nConnection: keep-alive\r\n\r\n`
          );
        })
      );

      expect(received).toBe(expected);
    }
  );

  it("answers a client that closes its sending side after a plain request", async () => {
    const response =
      "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok";

    const received = await run(
      Effect.gen(function* forwardHalfClosedRequest() {
        const upstream = yield* httpServer(response);
        const proxy = yield* makeSharedProxy();
        const channel = yield* proxy.attach(policyOf("127.0.0.1"), tcp);
        const client = yield* openClient(channel.address);

        yield* client.sendAndEnd(
          `GET http://127.0.0.1:${upstream.port}/ HTTP/1.1\r\n\r\n`
        );

        return yield* client.readAll;
      })
    );

    expect(received).toBe(response);
  });

  it.each([
    { body: "", framing: [], name: "a request without a body", pieces: [] },
    {
      body: "hello",
      framing: ["Content-Length: 5"],
      name: "a Content-Length body",
      pieces: ["hel", "lo"],
    },
    {
      body: "5;x=1\r\nhello\r\n0\r\nX-T: 1\r\n\r\n",
      framing: ["Transfer-Encoding: chunked"],
      name: "a chunked body",
      pieces: ["5;x=1\r\nhel", "lo\r\n0\r\nX-T: 1\r", "\n\r\n"],
    },
  ])(
    "forwards $name and no byte the client sends after it",
    async ({ body, framing, pieces }) => {
      const response =
        "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok";

      let expected = "";

      const { forwarded, received } = await run(
        Effect.gen(function* forwardOneRequest() {
          const upstream = yield* recordingServer(
            response,
            (text) => text.length >= expected.length
          );

          expected = [
            "POST /first HTTP/1.1",
            `Host: 127.0.0.1:${upstream.port}`,
            ...framing,
            "Connection: close",
            "",
            body,
          ].join("\r\n");

          const proxy = yield* makeSharedProxy();
          const channel = yield* proxy.attach(policyOf("127.0.0.1"), tcp);

          const answer = yield* Effect.scoped(
            Effect.gen(function* sendPipelined() {
              const client = yield* openClient(channel.address);

              for (const piece of [
                [
                  `POST http://127.0.0.1:${upstream.port}/first HTTP/1.1`,
                  ...framing,
                  "",
                  "",
                ].join("\r\n"),
                ...pieces,
                `GET http://127.0.0.1:${upstream.port}/second HTTP/1.1\r\nProxy-Authorization: Basic eA==\r\n\r\n`,
              ]) {
                yield* client.send(piece);
              }

              return yield* client.readAll;
            })
          );

          return { forwarded: yield* upstream.received, received: answer };
        })
      );

      expect({ forwarded, received }).toStrictEqual({
        forwarded: expected,
        received: response,
      });
    }
  );

  it("answers 400 to a malformed chunked body", async () => {
    const status = await run(
      Effect.gen(function* refuseMalformedBody() {
        const upstream = yield* recordingServer("", () => false);
        const proxy = yield* makeSharedProxy();
        const channel = yield* proxy.attach(policyOf("127.0.0.1"), tcp);

        return yield* requestStatus(
          channel.address,
          `POST http://127.0.0.1:${upstream.port}/ HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n5\nhello\r\n0\r\n\r\n`
        );
      })
    );

    expect(status).toBe(400);
  });

  it("passes the client's half-close through a tunnel and keeps the reply", async () => {
    const received = await run(
      Effect.gen(function* tunnelClientHalfClose() {
        const echo = yield* echoServer;
        const proxy = yield* makeSharedProxy();
        const channel = yield* proxy.attach(policyOf("127.0.0.1"), tcp);
        const client = yield* openClient(channel.address);

        yield* client.send(connectRequest(`127.0.0.1:${echo}`));

        yield* client.readHead;

        yield* client.sendAndEnd("ping");

        return yield* client.readAll;
      })
    );

    expect(received).toBe(`${established}ping`);
  });

  it("passes the destination's half-close through a tunnel and keeps the client's bytes", async () => {
    const { received, sent } = await run(
      Effect.gen(function* tunnelDestinationHalfClose() {
        const greeter = yield* greetingServer("hello");
        const proxy = yield* makeSharedProxy();
        const channel = yield* proxy.attach(policyOf("127.0.0.1"), tcp);
        const client = yield* openClient(channel.address);

        yield* client.send(connectRequest(`127.0.0.1:${greeter.port}`));

        const answer = yield* client.readAll;

        yield* client.sendAndEnd("ping");

        return { received: answer, sent: yield* greeter.received };
      })
    );

    expect({ received, sent }).toStrictEqual({
      received: `${established}hello`,
      sent: "ping",
    });
  });

  it.each([
    {
      allow: ["example.com"],
      expected: 403,
      name: "a host that is not on the allow-list",
      request: (echo: number) => connectRequest(`127.0.0.1:${echo}`),
    },
    {
      allow: ["localhost"],
      expected: 403,
      name: "an allowed name that resolves to a loopback address",
      request: (echo: number) => connectRequest(`localhost:${echo}`),
    },
    {
      allow: ["*.example.com"],
      expected: 403,
      name: "a plain request to an address that is not listed",
      request: (echo: number) =>
        `GET http://127.0.0.1:${echo}/ HTTP/1.1\r\n\r\n`,
    },
    {
      allow: ["example.com"],
      expected: 400,
      name: "a request without an absolute URI",
      request: () => "GET / HTTP/1.1\r\nHost: example.com\r\n\r\n",
    },
    {
      allow: ["example.com"],
      expected: 431,
      name: "a request head above the size limit",
      request: () =>
        `GET http://example.com/ HTTP/1.1\r\nX-Fill: ${"a".repeat(20_000)}\r\n\r\n`,
    },
  ])("answers $name with $expected", async ({ allow, expected, request }) => {
    const status = await run(
      Effect.gen(function* refuseRequest() {
        const echo = yield* echoServer;
        const proxy = yield* makeSharedProxy();
        const channel = yield* proxy.attach(policyOf(...allow), tcp);

        return yield* requestStatus(channel.address, request(echo));
      })
    );

    expect(status).toBe(expected);
  });

  it("answers 502 when the destination refuses the connection", async () => {
    const status = await run(
      Effect.gen(function* refuseUnreachable() {
        const port = yield* closedPort;
        const proxy = yield* makeSharedProxy();
        const channel = yield* proxy.attach(policyOf("127.0.0.1"), tcp);

        return yield* requestStatus(
          channel.address,
          connectRequest(`127.0.0.1:${port}`)
        );
      })
    );

    expect(status).toBe(502);
  });

  it("answers 408 to a client that never finishes its request head", async () => {
    const status = await run(
      Effect.gen(function* timeOutSlowClient() {
        const proxy = yield* makeSharedProxy({
          limits: { headTimeout: "100 millis" },
        });

        const channel = yield* proxy.attach(policyOf("example.com"), tcp);

        return yield* requestStatus(channel.address, "CONNECT example.com:443");
      })
    );

    expect(status).toBe(408);
  });

  it("applies the policy of the channel a request arrives on", async () => {
    const statuses = await run(
      Effect.gen(function* separateSandboxes() {
        const echo = yield* echoServer;
        const proxy = yield* makeSharedProxy();
        const strict = yield* proxy.attach(policyOf("example.com"), tcp);
        const open = yield* proxy.attach(policyOf("127.0.0.1"), tcp);
        const request = connectRequest(`127.0.0.1:${echo}`);

        return [
          yield* requestStatus(strict.address, request),
          yield* requestStatus(open.address, request),
        ];
      })
    );

    expect(statuses).toStrictEqual([403, 200]);
  });

  it.each([
    { listener: () => tcp, name: "TCP" },
    {
      listener: (directory: string) =>
        ({ _tag: "Unix", path: `${directory}/proxy.sock` }) as const,
      name: "Unix socket",
    },
  ])(
    "closes a $name channel and its tunnels when the sandbox is removed",
    async ({ listener }) => {
      const { reconnect, tunnel } = await run(
        Effect.gen(function* removeSandbox() {
          const fs = yield* FileSystem.FileSystem;
          const directory = yield* fs.makeTempDirectoryScoped();
          const echo = yield* echoServer;
          const proxy = yield* makeSharedProxy();
          const sandbox = yield* Scope.make();

          const channel = yield* Scope.provide(
            proxy.attach(policyOf("127.0.0.1"), listener(directory)),
            sandbox
          );

          const client = yield* openClient(channel.address);

          yield* client.send(connectRequest(`127.0.0.1:${echo}`));

          yield* client.readHead;

          yield* Scope.close(sandbox, Exit.void);

          return {
            reconnect: yield* Effect.exit(
              requestStatus(
                channel.address,
                connectRequest(`127.0.0.1:${echo}`)
              )
            ),
            tunnel: yield* client.readAll,
          };
        })
      );

      expect(tunnel).toBe(established);
      expect(Exit.isFailure(reconnect)).toBeTruthy();
    }
  );

  it("runs while any sandbox is attached and stops after the last", async () => {
    const observed = await run(
      Effect.gen(function* countUsers() {
        const echo = yield* echoServer;
        const lifecycle: string[] = [];

        const proxy = yield* makeSharedProxy({
          resolver: Effect.acquireRelease(
            Effect.orDie(NodeDns.make()).pipe(
              Effect.tap(() => Effect.sync(() => lifecycle.push("start")))
            ),
            () => Effect.sync(() => lifecycle.push("stop"))
          ),
        });

        const first = yield* Scope.make();
        const second = yield* Scope.make();

        yield* Scope.provide(proxy.attach(policyOf("127.0.0.1"), tcp), first);

        const remaining = yield* Scope.provide(
          proxy.attach(policyOf("127.0.0.1"), tcp),
          second
        );

        yield* Scope.close(first, Exit.void);

        const afterFirst = [...lifecycle];

        const status = yield* requestStatus(
          remaining.address,
          connectRequest(`127.0.0.1:${echo}`)
        );

        yield* Scope.close(second, Exit.void);

        const afterLast = [...lifecycle];

        yield* proxy.attach(policyOf("127.0.0.1"), tcp);

        return { afterFirst, afterLast, status, again: [...lifecycle] };
      })
    );

    expect(observed).toStrictEqual({
      afterFirst: ["start"],
      afterLast: ["start", "stop"],
      again: ["start", "stop", "start"],
      status: 200,
    });
  });

  it("keeps the port of a closed channel, so no other listener takes it", async () => {
    const taken = await run(
      Effect.gen(function* takeClosedPort() {
        const proxy = yield* makeSharedProxy();
        const sandbox = yield* Scope.make();

        const channel = yield* Scope.provide(
          proxy.attach(policyOf("127.0.0.1"), tcp),
          sandbox
        );

        yield* Scope.close(sandbox, Exit.void);

        return yield* listenOn(portOf(channel.address));
      })
    );

    expect(taken).toBe("refused");
  });

  it("keeps the ports of only the most recent closed channels, so a later channel may take an older one", async () => {
    const result = await run(
      Effect.gen(function* releaseOldPorts() {
        const wanted: number[] = [];

        const proxy = yield* makeSharedProxy({
          listen: () =>
            NodeSocketServer.make({
              allowHalfOpen: true,
              host: "127.0.0.1",
              port: wanted.shift() ?? 0,
            }),
        });

        const attachThenClose = Effect.gen(function* attachOnce() {
          const sandbox = yield* Scope.make();

          const channel = yield* Scope.provide(
            proxy.attach(policyOf("127.0.0.1"), tcp),
            sandbox
          );

          yield* Scope.close(sandbox, Exit.void);

          return portOf(channel.address);
        });

        const first = yield* attachThenClose;

        let laterChannels = 0;

        while (laterChannels < 1000 && (yield* listenOn(first)) === "refused") {
          yield* attachThenClose;

          laterChannels += 1;
        }

        wanted.push(first);

        const later = yield* proxy.attach(policyOf("127.0.0.1"), tcp);

        return {
          kept: laterChannels > 0 && laterChannels < 1000,
          reused: portOf(later.address) === first,
        };
      })
    );

    expect(result).toStrictEqual({ kept: true, reused: true });
  });

  it("never gives a new channel the port of an earlier channel, even when the system hands that port out again", async () => {
    const result = await run(
      Effect.gen(function* reusePort() {
        const handedOut: number[] = [];
        const wanted: number[] = [];

        const proxy = yield* makeSharedProxy({
          listen: () =>
            NodeSocketServer.make({
              allowHalfOpen: true,
              host: "127.0.0.1",
              port: wanted.shift() ?? 0,
            }).pipe(
              Effect.tap((server) =>
                Effect.sync(() => {
                  handedOut.push(portOf(server.address));
                })
              )
            ),
        });

        const earlierScope = yield* Scope.make();

        const earlier = yield* proxy
          .attach(policyOf("127.0.0.1"), tcp)
          .pipe(Scope.provide(earlierScope));

        const port = portOf(earlier.address);

        yield* Scope.close(earlierScope, Exit.void);

        wanted.push(port);

        const later = yield* proxy.attach(policyOf("127.0.0.1"), tcp);

        const oldPort = yield* openClient(earlier.address).pipe(
          Effect.flatMap((client) => client.readAll),
          Effect.timeoutOption("300 millis"),
          Effect.match({
            onFailure: () => "refused",
            onSuccess: () => "accepted",
          }),
          Effect.scoped
        );

        return {
          handedOutAgain: handedOut.filter((each) => each === port).length,
          laterPort: portOf(later.address) === port ? "reused" : "fresh",
          oldPort,
        };
      })
    );

    expect(result).toStrictEqual({
      handedOutAgain: 2,
      laterPort: "fresh",
      oldPort: "refused",
    });
  });
});
