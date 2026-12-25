import * as NodeDns from "@effect/platform-node-shared/NodeDns";
import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as NodeSocket from "@effect/platform-node-shared/NodeSocket";
import * as NodeSocketServer from "@effect/platform-node-shared/NodeSocketServer";
import { afterAll, afterEach, describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Fn from "effect/Function";
import * as Inspectable from "effect/Inspectable";
import * as Logger from "effect/Logger";
import * as Dns from "effect/net/Dns";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Random from "effect/Random";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import type * as SocketServer from "effect/socket/SocketServer";
import { createCoverageTracker, createTrace } from "vitest-spock";
import type { TraceLine } from "vitest-spock";
import { runSpockTrace } from "vitest-spock/node";

import { serveConnection } from "../../src/net/connection.ts";
import { Listeners } from "../../src/net/listener.ts";
import type { Listen, Listener } from "../../src/net/listener.ts";
import { publishedPorts, reservedPorts } from "../../src/net/reservedPorts.ts";
import {
  closedPort,
  connectRequest,
  echoServer,
  endlessServer,
  exchange,
  greetingServer,
  lateServer,
  openClient,
  policyOf,
  proxyInScope,
  proxyOf,
  recordingServer,
  resettingServer,
  runFirst,
  requestStatus,
  sendSlowly,
  sendUntilStuck,
  slowReader,
  slowServer,
  stalledServer,
  twoPieceServer,
  unreadAnswer,
  unreadServer,
  unreadSlowServer,
  watchConnections,
} from "./sharedProxy.test-utils.ts";

const tcp: Listener = Listeners.Tcp();

const resolverOf = (hosts: Readonly<Record<string, readonly string[]>>) =>
  Effect.succeed(Result.getOrThrow(Dns.makeStatic({ hosts })));

const portOf = (address: NetAddress.SocketAddress) =>
  NetAddress.isUnixPathAddress(address) ? 0 : address.port;

const listenOn = (port: number) =>
  NodeSocketServer.make({ host: "127.0.0.1", port }).pipe(
    Effect.scoped,
    Effect.match({ onFailure: () => "refused", onSuccess: () => "taken" })
  );

const established = "HTTP/1.1 200 Connection Established\r\n\r\n";

const run = Effect.fnUntraced(function* run<A, E>(
  program: Effect.Effect<A, E, FileSystem.FileSystem | Scope.Scope>
) {
  return yield* program.pipe(
    Effect.scoped,
    Effect.provide(NodeFileSystem.layer)
  );
});

const uploadRequest = (authority: string) =>
  `POST http://${authority}/ HTTP/1.1\r\nContent-Length: 1000000000000\r\n\r\n`;

const proxiedUploads = [
  { name: "tunnel", request: connectRequest },
  { name: "request", request: uploadRequest },
];

const proxiedRequests = [
  { name: "tunnel", request: connectRequest },
  {
    name: "request",
    request: (authority: string) => `GET http://${authority}/ HTTP/1.1\r\n\r\n`,
  },
];

const longText = `HTTP/1.1 200 OK\r\nX-Fill: ${"a".repeat(20_000)}\r\n\r\n`;

interface Ports {
  readonly channel: number;
  readonly closed: number;
  readonly cutOff: number;
  readonly mute: number;
  readonly resetting: number;
  readonly silent: number;
  readonly talkative: number;
}

const framings = {
  chunked: (data: string) => {
    const size = data.length.toString(16);
    const chunk = data === "" ? "" : `${size};x=1\r\n${data}\r\n`;

    return {
      body: `${chunk}0\r\nX-T: 1\r\n\r\n`,
      header: ["Transfer-Encoding: chunked"],
    };
  },
  length: (data: string) => ({
    body: data,
    header: [`Content-Length: ${data.length}`],
  }),
  none: () => ({ body: "", header: [] }),
};

type Client = Effect.Success<ReturnType<typeof openClient>>;

const afterRequest = {
  "another request": (client: Client, origin: string) =>
    client.send(
      `GET http://${origin}/second HTTP/1.1\r\nX-Fill: ${"a".repeat(200_000)}\r\n\r\n`
    ),
  "half-close": (client: Client) => client.sendAndEnd(""),
  nothing: () => Effect.void,
};

const Exchange = Schema.Struct({
  after: Schema.Literals(["another request", "half-close", "nothing"]),
  cuts: Schema.Array(
    Schema.Int.check(Schema.isBetween({ maximum: 4000, minimum: 0 }))
  ).check(Schema.isMaxLength(4)),
  framing: Schema.Literals(["chunked", "length", "none"]),
  host: Schema.Literals(["127.0.0.1", "inside.test"]),
  interim: Schema.Boolean,
  pipelined: Schema.Boolean,
  size: Schema.Int.check(Schema.isBetween({ maximum: 100, minimum: 0 })),
});

describe("shared proxy", () => {
  it.live.prop(
    "forwards a plain request and its body as they arrive, however the client sends them, no byte after it, and the response",
    [Exchange],
    ([{ after, cuts, framing, host, interim, pipelined, size }]) =>
      Effect.gen(function* forwardRequest() {
        const upstream = yield* recordingServer(
          [
            interim ? "HTTP/1.1 100 Continue\r\n\r\n" : "",
            "HTTP/1.1 200 OK\r\nConnection: keep-alive, X-Hop\r\nKeep-Alive: timeout=5\r\n",
            "X-Hop: 1\r\nContent-Length: 2\r\n\r\nok",
          ].join("")
        );

        const origin = `${host}:${upstream.port}`;

        const { body, header } = framings[framing](
          "a\r\n0\r\n\r\n".repeat(size)
        );

        const head = [
          "POST /path?q=1 HTTP/1.1",
          `Host: ${origin}`,
          ...header,
          "Connection: close",
          "",
          "",
        ].join("\r\n");

        const proxy = yield* proxyOf({
          resolver: resolverOf({ "inside.test": ["127.0.0.1"] }),
        });

        const channel = yield* proxy.attach(
          policyOf("127.0.0.1", "inside.test"),
          tcp
        );

        const client = yield* openClient(channel.address);

        const first = [
          `POST http://${origin}/path?q=1 HTTP/1.1`,
          "Host: elsewhere.example",
          "Proxy-Authorization: Basic eA==",
          ...header,
          "",
          "",
        ].join("\r\n");

        if (pipelined) {
          yield* client.send(
            `${first}${body}GET http://${origin}/ HTTP/1.1\r\n\r\n`
          );
        } else {
          yield* client.send(first);

          yield* upstream.arrived(head.length);
        }

        const ends = Arr.sort(
          [...cuts.map((cut) => cut % (body.length + 1)), body.length],
          Order.Number
        );

        for (const [index, end] of pipelined ? [] : ends.entries()) {
          yield* client.send(body.slice(ends[index - 1] ?? 0, end));

          yield* upstream.arrived(head.length + end);
        }

        yield* upstream.arrived(head.length + body.length);

        yield* afterRequest[after](client, origin);

        yield* upstream.answer;

        const continued = interim ? "HTTP/1.1 100 Continue\r\n\r\n" : "";

        return Equal.equals(
          [yield* upstream.received, yield* client.readAll],
          [
            head + body,
            `${continued}HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok`,
          ]
        );
      }).pipe(Effect.scoped),
    { arbitrary: { runs: 40 } }
  );

  it.live(
    "passes the client's half-close through a tunnel and keeps the reply",
    Effect.fnUntraced(function* passesTheClientS() {
      const received = yield* run(
        Effect.gen(function* tunnelClientHalfClose() {
          const echo = yield* echoServer;
          const proxy = yield* proxyInScope;
          const channel = yield* proxy.attach(policyOf("127.0.0.1"), tcp);
          const client = yield* openClient(channel.address);

          const request = connectRequest(`127.0.0.1:${echo}`);

          yield* client.sendAndEnd(`${request}ping`);

          return yield* client.readAll;
        })
      );

      expect(received).toBe(`${established}ping`);
    })
  );

  it.live(
    "passes the destination's half-close through a tunnel and keeps the client's bytes",
    Effect.fnUntraced(function* passesTheDestinationS() {
      const { received, sent } = yield* run(
        Effect.gen(function* tunnelDestinationHalfClose() {
          const greeter = yield* greetingServer("hello");
          const proxy = yield* proxyInScope;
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
    })
  );

  it.live(
    "carries every byte through a tunnel to a destination that ended its side and reads slowly",
    Effect.fnUntraced(function* carriesEveryByte() {
      const sizes = Arr.makeBy(12, (step) => 2_000_000 + 8000 * step);

      const received = yield* run(
        Effect.gen(function* tunnelToSlowReader() {
          const proxy = yield* proxyInScope;
          const channel = yield* proxy.attach(policyOf("127.0.0.1"), tcp);

          return yield* Effect.forEach(
            sizes,
            Effect.fnUntraced(function* sendAll(size) {
              const reader = yield* slowReader;
              const client = yield* openClient(channel.address);

              yield* client.send(connectRequest(`127.0.0.1:${reader.port}`));

              yield* client.sendAndEnd("a".repeat(size));

              return yield* reader.received;
            }),
            { concurrency: "unbounded" }
          );
        })
      );

      expect(received).toStrictEqual(sizes);
    })
  );

  it.live.each([
    {
      expected: "403 Forbidden",
      name: "a host that is not on the allow-list",
      request: () => connectRequest("example.org:443"),
    },
    {
      expected: "403 Forbidden",
      name: "a client that still sends its body",
      request: () =>
        `POST http://example.org/ HTTP/1.1\r\nContent-Length: 1000000\r\n\r\n${"a".repeat(1_000_000)}`,
    },
    {
      expected: "403 Forbidden",
      name: "an allowed name with an address that is not public",
      request: ({ silent }) => connectRequest(`inside.test:${silent}`),
    },
    {
      expected: "403 Forbidden",
      name: "an allowed name with a public address and then a private one",
      request: () => connectRequest("rebinding.test:443"),
    },
    {
      expected: "403 Forbidden",
      name: "an allowed name with one local address and the port of a channel",
      request: ({ channel }) => connectRequest(`mixed.test:${channel}`),
    },
    {
      expected: "502 Bad Gateway",
      name: "an allowed name without an address",
      request: () => connectRequest("missing.test:443"),
    },
    {
      expected: "502 Bad Gateway",
      name: "a destination that refuses the connection",
      request: ({ closed }) => connectRequest(`127.0.0.1:${closed}`),
    },
    {
      expected: "502 Bad Gateway",
      name: "a response head above the size limit",
      request: ({ talkative }) =>
        `GET http://127.0.0.1:${talkative}/ HTTP/1.1\r\n\r\n`,
    },
    {
      expected: "502 Bad Gateway",
      name: "a server that closes without an answer",
      request: ({ mute }) => `GET http://127.0.0.1:${mute}/ HTTP/1.1\r\n\r\n`,
    },
    {
      expected: "502 Bad Gateway",
      name: "a server that closes within the head of its answer",
      request: ({ cutOff }) =>
        `GET http://127.0.0.1:${cutOff}/ HTTP/1.1\r\n\r\n`,
    },
    {
      expected: "502 Bad Gateway",
      name: "a server that resets the connection before its answer",
      request: ({ resetting }) =>
        `GET http://127.0.0.1:${resetting}/ HTTP/1.1\r\n\r\n`,
    },
    {
      expected: "400 Bad Request",
      name: "a request without an absolute URI",
      request: () => "GET / HTTP/1.1\r\nHost: inside.test\r\n\r\n",
    },
    {
      expected: "400 Bad Request",
      name: "a malformed chunked body",
      request: ({ silent }) =>
        `POST http://127.0.0.1:${silent}/ HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n5\nhello`,
    },
    {
      expected: "400 Bad Request",
      name: "a body that ends early",
      request: ({ silent }) =>
        `POST http://127.0.0.1:${silent}/ HTTP/1.1\r\nContent-Length: 5\r\n\r\nhell`,
    },
    {
      expected: "431 Request Header Fields Too Large",
      name: "a request head above the size limit",
      request: () => `GET ${longText}`,
    },
  ] satisfies {
    expected: string;
    name: string;
    request: (ports: Ports) => string;
  }[])(
    "answers $name with $expected",
    Effect.fnUntraced(function* answersWith({ expected, request }) {
      const answer = yield* run(
        Effect.gen(function* refuseRequest() {
          const silent = yield* recordingServer("");
          const talkative = yield* recordingServer(longText);

          const mute = yield* greetingServer("");
          const cutOff = yield* greetingServer("HTTP/1.1 200 OK\r\n");

          yield* talkative.answer;

          const proxy = yield* proxyOf({
            resolver: resolverOf({
              "inside.test": ["127.0.0.1", "::1"],
              "mixed.test": ["127.0.0.1", "2.5.0.1"],
              "rebinding.test": ["2.5.0.1", "192.0.2.1"],
            }),
          });

          const channel = yield* proxy.attach(
            policyOf("*.test", "127.0.0.1"),
            tcp
          );

          const client = yield* openClient(channel.address);

          yield* client.sendAndEnd(
            request({
              channel: portOf(channel.address),
              closed: yield* closedPort,
              cutOff: cutOff.port,
              mute: mute.port,
              resetting: yield* resettingServer,
              silent: silent.port,
              talkative: talkative.port,
            })
          );

          return yield* client.readAll;
        })
      );

      const [head = "", body = ""] = answer.split("\r\n\r\n");

      expect(head.split("\r\n")).toStrictEqual([
        `HTTP/1.1 ${expected}`,
        "Content-Type: text/plain; charset=utf-8",
        `Content-Length: ${body.length}`,
        "Connection: close",
      ]);

      expect(body).toMatch(/^\S.*\n$/u);
    })
  );

  it.live(
    "finishes a response that started before the client ended its upload early, and writes no second one",
    Effect.fnUntraced(function* finishesAResponseThat() {
      const received = yield* run(
        Effect.gen(function* endUploadEarly() {
          const upstream = yield* twoPieceServer(
            "HTTP/1.1 413 Content Too Large\r\nContent-Length: 10\r\n\r\nfirst",
            "final"
          );

          const proxy = yield* proxyInScope;
          const channel = yield* proxy.attach(policyOf("127.0.0.1"), tcp);
          const client = yield* openClient(channel.address);

          yield* client.send(
            `POST http://127.0.0.1:${upstream}/ HTTP/1.1\r\nContent-Length: 100\r\n\r\nbody`
          );

          yield* client.readUntil((text) => text.endsWith("first"));

          yield* client.sendAndEnd("");

          return yield* client.readAll;
        })
      );

      expect(received).toBe(
        "HTTP/1.1 413 Content Too Large\r\nContent-Length: 10\r\nConnection: close\r\n\r\nfirstfinal"
      );
    })
  );

  it.live(
    "ends a request whose client closed its side when the destination does not answer in time",
    Effect.fnUntraced(function* endsARequestWhose() {
      const { closed, received } = yield* run(
        Effect.gen(function* leaveBeforeAnswer() {
          const upstream = yield* recordingServer("");

          const proxy = yield* proxyOf({
            limits: { idleTimeout: "100 millis" },
          });

          const channel = yield* proxy.attach(policyOf("127.0.0.1"), tcp);
          const client = yield* openClient(channel.address);

          yield* client.sendAndEnd(
            `GET http://127.0.0.1:${upstream.port}/ HTTP/1.1\r\n\r\n`
          );

          return {
            closed: yield* Effect.timeoutOption(upstream.received, "2 seconds"),
            received: yield* client.readAll,
          };
        })
      );

      expect(closed.pipe(Option.isSome)).toBeTruthy();
      expect(received).toMatch(/^HTTP\/1\.1 504 Gateway Timeout\r\n/u);
    })
  );

  it.live(
    "keeps an answer whose client closed its side for as long as pieces arrive, and ends it once they stop",
    Effect.fnUntraced(function* keepsAnAnswerWhose() {
      const { ended, received } = yield* run(
        Effect.gen(function* stopMidway() {
          const upstream = yield* slowServer(
            [
              "HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\n",
              "a",
              "b",
              "c",
              "d",
            ],
            "150 millis"
          );

          const proxy = yield* proxyOf({
            limits: { idleTimeout: "400 millis" },
          });

          const channel = yield* proxy.attach(policyOf("127.0.0.1"), tcp);
          const client = yield* openClient(channel.address);

          yield* client.sendAndEnd(
            `GET http://127.0.0.1:${upstream.port}/ HTTP/1.1\r\n\r\n`
          );

          return {
            received: yield* client.readAll,
            ended: yield* Effect.timeoutOption(upstream.ended, "2 seconds"),
          };
        })
      );

      expect(ended).toStrictEqual(Option.some(true));

      expect(received).toBe(
        "HTTP/1.1 200 OK\r\nContent-Length: 9\r\nConnection: close\r\n\r\nabcd"
      );
    })
  );

  it.live(
    "waits longer than that for an answer while the client stays",
    Effect.fnUntraced(function* waitsLongerThanThat() {
      const received = yield* run(
        Effect.gen(function* answerLate() {
          const upstream = yield* slowServer(
            ["HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nlate"],
            "300 millis"
          );

          const proxy = yield* proxyOf({
            limits: { idleTimeout: "50 millis" },
          });

          const channel = yield* proxy.attach(policyOf("127.0.0.1"), tcp);
          const client = yield* openClient(channel.address);

          yield* client.send(
            `GET http://127.0.0.1:${upstream.port}/ HTTP/1.1\r\n\r\n`
          );

          return yield* client.readUntil((text) => text.endsWith("late"));
        })
      );

      expect(received).toMatch(/^HTTP\/1\.1 200 OK\r\n/u);
    })
  );

  it.live.each(["client", "destination"])(
    "ends a tunnel that is quiet once its %s ended its side",
    Effect.fnUntraced(function* endsAQuietTunnel(side) {
      const watched = watchConnections();

      const closed = yield* run(
        Effect.gen(function* endOneSide() {
          const server = yield* unreadServer("");

          const proxy = yield* proxyOf({
            limits: { idleTimeout: "100 millis" },
            listen: watched.listen,
          });

          const channel = yield* proxy.attach(policyOf("127.0.0.1"), tcp);
          const client = yield* openClient(channel.address);

          yield* client.send(connectRequest(`127.0.0.1:${server.port}`));

          yield* client.readHead;

          yield* side === "client" ? client.sendAndEnd("") : server.answer;

          return yield* Effect.timeoutOption(watched.allClosed, "3 seconds");
        })
      );

      expect(closed).toStrictEqual(Option.some(true));
    })
  );

  it.live.each(proxiedUploads)(
    "ends a $name whose destination takes no more bytes, since it cannot tell whether the client is gone",
    Effect.fnUntraced(function* endsAStuckUpload({ request }) {
      const watched = watchConnections();

      const closed = yield* run(
        Effect.gen(function* fillDestination() {
          const server = yield* unreadServer("");

          const proxy = yield* proxyOf({
            limits: { idleTimeout: "100 millis" },
            listen: watched.listen,
          });

          const channel = yield* proxy.attach(policyOf("127.0.0.1"), tcp);
          const client = yield* openClient(channel.address);

          yield* client.send(request(`127.0.0.1:${server.port}`));

          yield* client
            .send("a".repeat(8_000_000))
            .pipe(Effect.ignore, Effect.forkScoped);

          return yield* Effect.timeoutOption(watched.allClosed, "3 seconds");
        })
      );

      expect(closed).toStrictEqual(Option.some(true));
    })
  );

  it.live(
    "keeps a tunnel that one side ended for as long as the other side sends pieces",
    Effect.fnUntraced(function* keepsAHalfOpenTunnel() {
      const pieces = ["a", "b", "c", "d"];

      const seen = yield* run(
        Effect.gen(function* sendPieces() {
          const late = yield* lateServer(pieces, "150 millis");
          const greeter = yield* greetingServer("");

          const proxy = yield* proxyOf({
            limits: { idleTimeout: "400 millis" },
          });

          const channel = yield* proxy.attach(policyOf("127.0.0.1"), tcp);
          const reader = yield* openClient(channel.address);
          const sender = yield* openClient(channel.address);

          yield* reader.sendAndEnd(connectRequest(`127.0.0.1:${late}`));

          yield* sender.send(connectRequest(`127.0.0.1:${greeter.port}`));

          yield* sender.readAll;

          yield* sendSlowly(sender.send, pieces, "150 millis");

          yield* sender.sendAndEnd("");

          return {
            fromDestination: yield* reader.readAll,
            toDestination: yield* greeter.received,
          };
        })
      );

      expect(seen).toStrictEqual({
        fromDestination: `${established}abcd`,
        toDestination: "abcd",
      });
    })
  );

  it.live.each(proxiedRequests)(
    "keeps the rest of an answer for a client that ended its side of a $name and reads late",
    Effect.fnUntraced(function* keepsTheRest({ request }) {
      const watched = watchConnections();

      const received = yield* run(
        Effect.gen(function* readLate() {
          const server = yield* unreadAnswer(watched);

          const proxy = yield* proxyOf({
            limits: { idleTimeout: "100 millis" },
            listen: watched.listen,
          });

          const channel = yield* proxy.attach(policyOf("127.0.0.1"), tcp);
          const client = yield* openClient(channel.address);

          const head = request(`127.0.0.1:${server.port}`);

          yield* client.sendAndEnd(`${head}question`);

          yield* server.isUnread;

          yield* Effect.sleep("500 millis");

          return yield* client.readAll;
        })
      );

      expect(received.slice(-10)).toBe("xxxthe end");
    })
  );

  it.live.each(proxiedRequests)(
    "ends a $name whose client ended its side and is gone before it read the answer",
    Effect.fnUntraced(function* endsForAGoneClient({ request }) {
      const watched = watchConnections();

      const closed = yield* run(
        Effect.gen(function* leaveUnread() {
          const server = yield* unreadAnswer(watched);

          const proxy = yield* proxyOf({
            limits: { idleTimeout: "100 millis" },
            listen: watched.listen,
          });

          const channel = yield* proxy.attach(policyOf("127.0.0.1"), tcp);
          const connection = yield* Scope.make();

          const client = yield* openClient(channel.address).pipe(
            Scope.provide(connection)
          );

          const head = request(`127.0.0.1:${server.port}`);

          yield* client.sendAndEnd(`${head}question`);

          yield* server.isUnread;

          yield* Scope.close(connection, Exit.void);

          return yield* Effect.timeoutOption(watched.allClosed, "3 seconds");
        })
      );

      expect(closed).toStrictEqual(Option.some(true));
    })
  );

  it.live.each(proxiedUploads)(
    "keeps the answer of a $name whose destination takes no more bytes, for as long as pieces arrive",
    Effect.fnUntraced(function* keepsARunningAnswer({ request }) {
      const received = yield* run(
        Effect.gen(function* answerWithoutReading() {
          const server = yield* unreadSlowServer(
            ["HTTP/1.1 200 OK\r\n\r\n", "a", "b", "c", "d", "e", "f"],
            "150 millis"
          );

          const proxy = yield* proxyOf({
            limits: { idleTimeout: "400 millis" },
          });

          const channel = yield* proxy.attach(policyOf("127.0.0.1"), tcp);
          const client = yield* openClient(channel.address);

          yield* client.send(request(`127.0.0.1:${server}`));

          yield* client
            .send("a".repeat(8_000_000))
            .pipe(Effect.ignore, Effect.forkScoped);

          return yield* client.readUntil((text) => text.endsWith("f"));
        })
      );

      expect(received.slice(-10)).toBe("\r\n\r\nabcdef");
    })
  );

  it.live(
    "tells the client of an upload that the server took no more bytes",
    Effect.fnUntraced(function* tellsAboutAStuckUpload() {
      const received = yield* run(
        Effect.gen(function* fillServer() {
          const server = yield* unreadServer("");

          const proxy = yield* proxyOf({
            limits: { idleTimeout: "100 millis" },
          });

          const channel = yield* proxy.attach(policyOf("127.0.0.1"), tcp);
          const client = yield* openClient(channel.address);

          yield* client.send(uploadRequest(`127.0.0.1:${server.port}`));

          yield* client
            .send("a".repeat(8_000_000))
            .pipe(Effect.ignore, Effect.forkScoped);

          return yield* client.readUntil((text) => text.endsWith("\n"));
        })
      );

      expect(received).toMatch(/^HTTP\/1\.1 504 Gateway Timeout\r\n/u);
      expect(received).toContain("took no more bytes for 100ms");
    })
  );

  it.live(
    "keeps a quiet tunnel that both sides hold open",
    Effect.fnUntraced(function* keepsAQuietTunnel() {
      const received = yield* run(
        Effect.gen(function* pauseBeforePing() {
          const echo = yield* echoServer;

          const proxy = yield* proxyOf({
            limits: { idleTimeout: "20 millis" },
          });

          const channel = yield* proxy.attach(policyOf("127.0.0.1"), tcp);
          const client = yield* openClient(channel.address);

          yield* client.send(connectRequest(`127.0.0.1:${echo}`));

          yield* client.readHead;

          yield* Effect.sleep("300 millis");

          yield* client.sendAndEnd("ping");

          return yield* client.readAll;
        })
      );

      expect(received).toBe(`${established}ping`);
    })
  );

  it.live(
    "ends a connection whose refusal cannot be written, as Bun never finishes a write to a client that is gone",
    Effect.fnUntraced(function* endsAConnectionWhose() {
      const served = yield* run(
        Effect.gen(function* refuseGoneClient() {
          const dns = yield* resolverOf({});

          const limits = {
            connectTimeout: "1 second",
            headTimeout: "1 second",
            idleTimeout: "1 second",
            maxHeadBytes: 1000,
          } as const;

          const gone = Socket.make({
            reader: Effect.succeed({
              pull: Effect.succeed([
                new TextEncoder().encode("bad\r\n\r\n"),
              ] as const).pipe(Effect.delay("10 millis")),
              upgrade: () => Effect.never,
            }),
            writer: Effect.succeed({
              write: () => Effect.never,
              writeAll: () => Effect.never,
            }),
          });

          return yield* serveConnection({
            blocked: Effect.succeed([]),
            policy: policyOf(),
            report: () => Effect.void,
            dns,
            limits,
          })(gone).pipe(Effect.timeoutOption("4 seconds"));
        })
      );

      expect(Option.isSome(served)).toBeTruthy();
    })
  );

  it.live(
    "answers 408 to a client that never finishes its request head",
    Effect.fnUntraced(function* answersToAClient() {
      const status = yield* run(
        Effect.gen(function* timeOutSlowClient() {
          const proxy = yield* proxyOf({
            limits: { headTimeout: "100 millis" },
          });

          const channel = yield* proxy.attach(policyOf("example.com"), tcp);

          return yield* requestStatus(
            channel.address,
            "CONNECT example.com:443"
          );
        })
      );

      expect(status).toBe(408);
    })
  );

  it.live(
    "serves the next client after one that sends nothing",
    Effect.fnUntraced(function* servesTheNextClient() {
      const status = yield* run(
        Effect.gen(function* connectTwice() {
          const echo = yield* echoServer;
          const proxy = yield* proxyInScope;
          const channel = yield* proxy.attach(policyOf("127.0.0.1"), tcp);
          const silent = yield* openClient(channel.address);

          yield* silent.sendAndEnd("");

          yield* silent.readAll;

          return yield* requestStatus(
            channel.address,
            connectRequest(`127.0.0.1:${echo}`)
          );
        })
      );

      expect(status).toBe(200);
    })
  );

  it.live(
    "serves 512 connections of a channel at once, closes one more, and serves as many again after they ended",
    Effect.fnUntraced(function* limitsConnections() {
      const watched = watchConnections();

      const rounds = yield* run(
        Effect.gen(function* fillTwice() {
          const echo = yield* echoServer;

          const proxy = yield* proxyOf({
            limits: { headTimeout: "1 minute" },
            listen: watched.listen,
          });

          const { address } = yield* proxy.attach(policyOf("127.0.0.1"), tcp);
          const blockedRequest = connectRequest("example.org:443");

          const requests = [
            "",
            "malformed\r\n\r\n",
            blockedRequest,
            connectRequest(`127.0.0.1:${echo}`),
          ];

          const fill = Effect.gen(function* fillChannel() {
            const clients = yield* Effect.replicateEffect(
              openClient(address),
              512
            );

            const oneMore = yield* exchange(address, blockedRequest).pipe(
              Effect.orElseSucceed(() => "")
            );

            const heads = yield* Effect.forEach(
              clients,
              (client, index) =>
                client
                  .sendAndEnd(requests[index % requests.length] ?? "")
                  .pipe(Effect.andThen(client.readAll)),
              { concurrency: 16 }
            );

            return {
              answers: heads.map((head) => head.split("\r\n")[0]),
              oneMore,
            };
          }).pipe(
            Effect.scoped,
            Effect.tap(() => watched.allClosed)
          );

          return [yield* fill, yield* fill];
        })
      );

      const answers = [
        "",
        "HTTP/1.1 400 Bad Request",
        "HTTP/1.1 403 Forbidden",
        "HTTP/1.1 200 Connection Established",
      ];

      const full = {
        answers: Arr.makeBy(512, (index) => answers[index % answers.length]),
        oneMore: "",
      };

      expect(rounds).toStrictEqual([full, full]);
    })
  );

  it.live(
    "applies the policy of the channel a request arrives on",
    Effect.fnUntraced(function* appliesThePolicyOf() {
      const statuses = yield* run(
        Effect.gen(function* separateSandboxes() {
          const echo = yield* echoServer;
          const proxy = yield* proxyInScope;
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
    })
  );

  it.live.each([
    { listener: () => tcp, name: "TCP" },
    {
      listener: (directory: string) =>
        Listeners.Unix({ path: `${directory}/proxy.sock` }),
      name: "Unix socket",
    },
  ])(
    "closes a $name channel and its tunnels when the sandbox is removed",
    Effect.fnUntraced(function* closesAChannelAnd({ listener }) {
      const { reconnect, tunnel } = yield* run(
        Effect.gen(function* removeSandbox() {
          const fs = yield* FileSystem.FileSystem;
          const directory = yield* fs.makeTempDirectoryScoped();
          const echo = yield* echoServer;
          const proxy = yield* proxyInScope;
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
            reconnect: yield* exchange(
              channel.address,
              connectRequest(`127.0.0.1:${echo}`)
            ).pipe(Effect.orElseSucceed(() => "")),
            tunnel: yield* client.readAll,
          };
        })
      );

      expect(tunnel).toBe(established);
      expect(reconnect).toBe("");
    })
  );

  it.live(
    "closes a tunnel whose destination does not read when the sandbox is removed",
    Effect.fnUntraced(function* closesATunnelWhose() {
      const closed = yield* run(
        Effect.gen(function* removeStalledSandbox() {
          const stalled = yield* stalledServer;
          const proxy = yield* proxyInScope;
          const sandbox = yield* Scope.make();

          const channel = yield* Scope.provide(
            proxy.attach(policyOf("127.0.0.1"), tcp),
            sandbox
          );

          const client = yield* openClient(channel.address);

          yield* client.send(connectRequest(`127.0.0.1:${stalled.port}`));

          yield* sendUntilStuck(client);

          yield* Scope.close(sandbox, Exit.void);

          return yield* Effect.timeoutOption(stalled.closed, "2 seconds");
        })
      );

      expect(closed).toStrictEqual(Option.some(true));
    })
  );

  it.live.each(
    ["TCP", "Unix"].flatMap((name) => [
      { name, request: connectRequest },
      {
        name,
        request: (host: string) => `GET http://${host}/ HTTP/1.1\r\n\r\n`,
      },
    ])
  )(
    "closes a $name channel whose client does not read the end of an answer, and then the proxy",
    Effect.fnUntraced(function* closesAnUnreadChannel({ name, request }) {
      const watched = watchConnections();

      const received = yield* run(
        Effect.gen(function* leaveTheEndUnread() {
          const fs = yield* FileSystem.FileSystem;
          const path = `${yield* fs.makeTempDirectoryScoped()}/proxy.sock`;
          const authority = `127.0.0.1:${yield* endlessServer(watched)}`;
          const proxyScope = yield* Scope.make();

          const proxy = yield* proxyOf({ listen: watched.listen }).pipe(
            Scope.provide(proxyScope)
          );

          const sandbox = yield* Scope.make();

          const { address } = yield* proxy
            .attach(
              policyOf("127.0.0.1"),
              name === "TCP" ? tcp : Listeners.Unix({ path })
            )
            .pipe(Scope.provide(sandbox));

          const client = yield* openClient(address);

          yield* client.sendAndEnd(`${request(authority)}go`);

          yield* watched.endedUnread;

          yield* Scope.close(sandbox, Exit.void);

          yield* Scope.close(proxyScope, Exit.void);

          return yield* client.readAll;
        })
      );

      expect(received).toContain("x");
    })
  );

  it.live(
    "runs while any sandbox is attached and stops after the last",
    Effect.fnUntraced(function* runsWhileAnySandbox() {
      const observed = yield* run(
        Effect.gen(function* countUsers() {
          const echo = yield* echoServer;
          const lifecycle: string[] = [];

          const proxy = yield* proxyOf({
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
    })
  );

  it.live(
    "keeps the port of a closed channel, so no other listener takes it",
    Effect.fnUntraced(function* keepsThePortOf() {
      const taken = yield* run(
        Effect.gen(function* takeClosedPort() {
          const proxy = yield* proxyInScope;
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
    })
  );

  it.live(
    "keeps the ports of only the most recent closed channels, so another program may take an older one",
    Effect.fnUntraced(function* keepsThePortsOf() {
      const result = yield* run(
        Effect.gen(function* releaseOldPorts() {
          const belowEphemeralPorts = yield* Random.nextIntBetween(
            10_000,
            30_000
          ).pipe(
            Effect.repeat({
              until: (port) =>
                Effect.map(listenOn(port), (outcome) => outcome === "taken"),
            })
          );

          const wanted = [belowEphemeralPorts];

          const proxy = yield* proxyOf({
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

          while (
            laterChannels < 1000 &&
            (yield* listenOn(first)) === "refused"
          ) {
            yield* attachThenClose;

            laterChannels += 1;
          }

          const open = yield* proxy.attach(policyOf("127.0.0.1"), tcp);
          const request = connectRequest(`127.0.0.1:${first}`);
          const status = yield* requestStatus(open.address, request);

          wanted.push(first);

          const later = yield* proxy.attach(policyOf("127.0.0.1"), tcp);

          return {
            kept: laterChannels > 0 && laterChannels < 1000,
            reused: portOf(later.address) === first,
            status,
          };
        })
      );

      expect(result).toStrictEqual({ kept: true, reused: true, status: 502 });
    })
  );
});

const runWarned = Effect.fnUntraced(function* runWarned<A, E>(
  program: Effect.Effect<A, E, FileSystem.FileSystem | Scope.Scope>
) {
  const warnings: string[] = [];

  const logger = Logger.make(({ cause, logLevel, message }) => {
    if (logLevel === "Warn") {
      warnings.push(Inspectable.toStringUnknown(message), Cause.pretty(cause));
    }
  });

  const result = yield* run(
    program.pipe(Effect.provide(Logger.layer([logger])))
  );

  return { result, warnings: warnings.join("\n") };
});

const onLoopback = NodeSocketServer.make({ host: "127.0.0.1", port: 0 });

const attachWith = Effect.fnUntraced(function* attachWith(listen: Listen) {
  const { result, warnings } = yield* runWarned(
    proxyOf({ listen }).pipe(
      Effect.flatMap((proxy) => proxy.attach(policyOf("127.0.0.1"), tcp)),
      Effect.as("attached")
    )
  );

  return { attached: result, warnings };
});

const withHandler =
  (
    before: (
      server: SocketServer.SocketServer["Service"]
    ) => Effect.Effect<void>
  ) =>
  () =>
    onLoopback.pipe(Effect.map((server) => runFirst(server, before(server))));

const withoutNetSocket = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.updateContext(effect, (context: Context.Context<R>) =>
    // SAFETY: the handlers of the proxy only look for NetSocket with Effect.serviceOption, so R does not hold it
    Fn.cast<
      Context.Context<Exclude<R, NodeSocket.NetSocket>>,
      Context.Context<R>
    >(Context.omit(NodeSocket.NetSocket)(context))
  );

const answerAndEnd = (socket: Socket.Socket) =>
  Socket.readerBytes(socket).pipe(
    Effect.andThen(socket.writer),
    Effect.flatMap((writer) => writer.write("bye")),
    Effect.scoped
  );

const withoutTellingServer = onLoopback.pipe(
  Effect.map((server) => ({
    ...server,
    run: <R, E, A>(
      handler: (socket: Socket.Socket) => Effect.Effect<A, E, R>
    ) => server.run((socket) => withoutNetSocket(handler(socket))),
  }))
);

describe("a channel whose server the proxy cannot unref", () => {
  it.live(
    "attaches and warns, when the connections of its server do not tell their server",
    Effect.fnUntraced(function* attachesAndWarnsWhen() {
      const { attached, warnings } = yield* attachWith(
        () => withoutTellingServer
      );

      expect(attached).toBe("attached");
      expect(warnings).toContain("keeps your process");
    })
  );

  it.live(
    "attaches and warns with the reason, when the probe cannot connect to its server",
    Effect.fnUntraced(function* attachesAndWarnsWith() {
      const port = yield* run(closedPort);

      const { attached, warnings } = yield* attachWith(() =>
        onLoopback.pipe(
          Effect.map((server) => ({
            ...server,
            address: NetAddress.inetAddressFromIpStringUnsafe(
              "127.0.0.1",
              port
            ),
          }))
        )
      );

      expect(attached).toBe("attached");
      expect(warnings).toContain("ECONNREFUSED");
    })
  );

  it.live(
    "attaches and warns, when its server answers the probe and ends its connection before a handler runs",
    Effect.fnUntraced(function* attachesAndWarnsWhen() {
      const { attached, warnings } = yield* attachWith(() =>
        onLoopback.pipe(
          Effect.map((server) => ({
            ...server,
            run: () => server.run(answerAndEnd),
          }))
        )
      );

      expect(attached).toBe("attached");
      expect(warnings).toContain("keeps your process");
    })
  );
});

const publishesFirstTwo = (opened: number[]) => () =>
  onLoopback.pipe(
    Effect.map((server) => {
      const port = portOf(server.address);

      if (opened.push(port) <= 2) {
        publishedPorts.add(port);
      }

      return server;
    })
  );

describe("a port that a sandbox on macOS published", () => {
  afterEach(() => {
    publishedPorts.clear();
  });

  it.live(
    "belongs to no later channel, and no proxy tunnels to it, also with loopback on the list",
    Effect.fnUntraced(function* belongsToNoChannel() {
      const seen = yield* run(
        Effect.gen(function* attachBesidePublished() {
          const opened: number[] = [];

          const proxy = yield* proxyOf({ listen: publishesFirstTwo(opened) });
          const { address } = yield* proxy.attach(policyOf("127.0.0.1"), tcp);
          const [first = 0] = opened;

          return {
            attached: opened.indexOf(portOf(address)),
            free: yield* listenOn(first),
            status: yield* requestStatus(
              address,
              connectRequest(`127.0.0.1:${first}`)
            ),
          };
        })
      );

      expect(seen).toStrictEqual({ attached: 2, free: "taken", status: 403 });
    })
  );
});

describe("the probe of a channel", () => {
  it.live(
    "connects to a port that the proxy already holds, so no other channel can tunnel to it",
    Effect.fnUntraced(function* connectsToAPort() {
      const held: boolean[] = [];

      const { attached } = yield* attachWith(
        withHandler((server) =>
          Effect.sync(() => {
            held.push(reservedPorts.has(portOf(server.address)));
          })
        )
      );

      expect([attached, held[0]]).toStrictEqual(["attached", true]);
    })
  );

  it.live(
    "warns of nothing, when the attach is interrupted during the probe",
    Effect.fnUntraced(function* warnsOfNothingWhen() {
      const probing = Deferred.makeUnsafe<boolean>();

      const { result, warnings } = yield* runWarned(
        Effect.gen(function* interruptDuringProbe() {
          const proxy = yield* proxyOf({
            listen: withHandler(() =>
              Deferred.succeed(probing, true).pipe(Effect.andThen(Effect.never))
            ),
          });

          const attaching = yield* Effect.forkChild(
            Effect.scoped(proxy.attach(policyOf("127.0.0.1"), tcp))
          );

          yield* Deferred.await(probing);

          yield* Fiber.interrupt(attaching);

          return Exit.hasInterrupts(yield* Fiber.await(attaching));
        })
      );

      expect({ interrupted: result, warnings }).toStrictEqual({
        interrupted: true,
        warnings: "",
      });
    })
  );
});

const repository = new URL("../../../..", import.meta.url).pathname;

const probeCoverage = createCoverageTracker();

const matchedProbes: (readonly TraceLine[])[] = [];

const logsWarning = (lines: readonly TraceLine[]) =>
  lines.some(({ state }) => state?.["warnings"] === 1);

const endsProbeBeforeHandler = (lines: readonly TraceLine[]) => {
  const actions = lines.map(({ action }) => action);

  const connected = actions.indexOf("connect");

  const served = actions.indexOf("serve", connected);

  return (
    connected !== -1 &&
    served !== -1 &&
    !actions.slice(connected, served).includes("handle")
  );
};

type Server = SocketServer.SocketServer["Service"];

const traceAttach = Effect.fnUntraced(function* traceAttach(
  changeServer: (server: Server, probing: Deferred.Deferred<boolean>) => Server,
  interrupts: boolean,
  published = 0
) {
  const probing = yield* Deferred.make<boolean>();

  const seen = {
    accepts: 0,
    interrupting: false,
    listens: 0,
    port: 0,
    runs: 0,
    warnings: 0,
  };

  const observe = (status: string) => ({
    status,
    reserved: reservedPorts.has(seen.port),
    warnings: seen.warnings,
  });

  const trace = createTrace(observe("Idle"));

  const logger = Logger.make(({ logLevel }) => {
    if (logLevel === "Warn") {
      seen.warnings += 1;
    }
  });

  const handle = Effect.serviceOption(NodeSocket.NetSocket).pipe(
    Effect.flatMap((netSocket) =>
      Effect.sync(() => {
        trace.step("handle", [Option.isSome(netSocket)], observe("Probing"));
      })
    )
  );

  const connect = Effect.sync(() => {
    trace.step("connect", [], observe("Probing"));
  });

  const accepting = (server: Server) =>
    ({
      ...server,
      run: <R, E, A>(
        handler: (socket: Socket.Socket) => Effect.Effect<A, E, R>
      ) => {
        seen.accepts += 1;

        const call = seen.accepts;

        return server.run((socket) =>
          call === 1
            ? Effect.andThen(connect, handler(socket))
            : handler(socket)
        );
      },
    }) satisfies Server;

  const traced = (server: Server) =>
    ({
      ...server,
      run: <R, E, A>(
        handler: (socket: Socket.Socket) => Effect.Effect<A, E, R>
      ) => {
        seen.runs += 1;

        const call = seen.runs;

        if (call === 1) {
          trace.step("probe", [], observe("Probing"));
        }

        if (call === 2 && !seen.interrupting) {
          trace.step("serve", [], observe("Serving"));
        }

        return server.run((socket) =>
          call === 1 ? Effect.andThen(handle, handler(socket)) : handler(socket)
        );
      },
    }) satisfies Server;

  const listen: Listen = () =>
    onLoopback.pipe(
      Effect.map((server) => {
        const changed = traced(changeServer(accepting(server), probing));

        seen.port = portOf(changed.address);

        seen.listens += 1;

        const isPublished = seen.listens <= published;

        if (isPublished) {
          publishedPorts.add(seen.port);
        }

        trace.step("listen", [isPublished], observe("Listening"));

        return changed;
      })
    );

  const proxy = yield* proxyOf({ listen });

  const attach = proxy.attach(policyOf("127.0.0.1"), tcp);

  const interruptDuringProbe = Effect.forkChild(Effect.scoped(attach)).pipe(
    Effect.tap(() => Deferred.await(probing)),
    Effect.tap(() =>
      Effect.sync(() => {
        seen.interrupting = true;
      })
    ),
    Effect.tap(Fiber.interrupt),
    Effect.tap(() =>
      Effect.sync(() => {
        trace.step("interrupt", [], observe("Interrupted"));
      })
    ),
    Effect.asVoid
  );

  const attachToEnd = attach.pipe(
    Effect.tap(() =>
      Effect.sync(() => {
        trace.step("attached", [], observe("Served"));
      })
    ),
    Effect.asVoid
  );

  yield* (interrupts ? interruptDuringProbe : attachToEnd).pipe(
    Effect.provide(Logger.layer([logger]))
  );

  return trace;
});

const checkAgainstProbeSpec = async (
  trace: Effect.Success<ReturnType<typeof traceAttach>>
) => {
  const { outcome, ...report } = await runSpockTrace(
    {
      model: "attach",
      ndjson: trace.toNdjson(),
      spec: "spec/sandbox_native/proxy_probe.spock",
    },
    { rootDir: repository }
  );

  probeCoverage.record({ ...report, outcome }, trace.lines());

  if (outcome.kind === "matches") {
    matchedProbes.push(trace.lines());
  }

  return outcome;
};

describe("the attach of a channel against spec/sandbox_native/proxy_probe.spock", () => {
  afterEach(() => {
    publishedPorts.clear();
  });

  afterAll(() => {
    probeCoverage.assertCoverage({
      requireActions: [
        "listen",
        "probe",
        "handle",
        "serve",
        "attached",
        "interrupt",
      ],
    });

    if (!matchedProbes.some(logsWarning)) {
      throw new Error("no matched trace of an attach logs a warning");
    }

    if (!matchedProbes.some(endsProbeBeforeHandler)) {
      throw new Error(
        "no matched trace has a probe that the server ends before a handler runs"
      );
    }
  });

  it.live.each<{
    readonly change: (
      server: Server,
      around: {
        readonly closed: number;
        readonly probing: Deferred.Deferred<boolean>;
      }
    ) => Server;
    readonly interrupts: boolean;
    readonly name: string;
    readonly published?: number;
  }>([
    {
      change: Fn.identity,
      interrupts: false,
      name: "serves a third server when a sandbox published the ports of the first two",
      published: 2,
    },
    {
      change: Fn.identity,
      interrupts: false,
      name: "unrefs its server and serves it without a warning",
    },
    {
      change: (server) => ({
        ...server,
        run: <R, E, A>(
          handler: (socket: Socket.Socket) => Effect.Effect<A, E, R>
        ) => server.run((socket) => withoutNetSocket(handler(socket))),
      }),
      interrupts: false,
      name: "serves with a warning a server it cannot unref",
    },
    {
      change: (server) => ({
        ...server,
        run: () => server.run(answerAndEnd),
      }),
      interrupts: false,
      name: "serves with a warning a server that ends the probe before a handler runs",
    },
    {
      change: (server, { closed }) => ({
        ...server,
        address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", closed),
      }),
      interrupts: false,
      name: "serves with a warning a server its probe cannot connect to",
    },
    {
      change: (server, { probing }) =>
        runFirst(
          server,
          Deferred.succeed(probing, true).pipe(Effect.andThen(Effect.never))
        ),
      interrupts: true,
      name: "warns of nothing when it is interrupted during the probe",
    },
  ])(
    "$name",
    Effect.fnUntraced(function* test({ change, interrupts, published }) {
      const closed = yield* run(closedPort);

      const trace = yield* run(
        traceAttach(
          (server, probing) => change(server, { closed, probing }),
          interrupts,
          published
        )
      );

      expect(
        yield* Effect.promise(async () => await checkAgainstProbeSpec(trace))
      ).toStrictEqual({
        kind: "matches",
      });
    })
  );
});
