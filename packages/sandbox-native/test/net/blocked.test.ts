import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Dns from "effect/net/Dns";
import * as Host from "effect/net/Host";
import type * as NetAddress from "effect/net/NetAddress";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { addBlocked, Blocked } from "../../src/net/blocked.ts";
import type { Policy } from "../../src/net/policy/policy.ts";
import { Listeners } from "../../src/net/sharedProxy.ts";
import type { Listener } from "../../src/net/sharedProxy.ts";
import {
  closedPort,
  connectRequest,
  exchange,
  policyOf,
  proxyOf,
  recordingServer,
  requestStatus,
} from "./sharedProxy.test-utils.ts";

const tcp: Listener = Listeners.Tcp();

const reserved = "tanstack-sandbox.internal";

const getRequest = (authority: string, path = "/") =>
  `GET http://${authority}${path} HTTP/1.1\r\n\r\n`;

const pageOf = (authority: string) => getRequest(authority, "/blocked");

const readBlocked = (address: NetAddress.SocketAddress) =>
  exchange(address, pageOf(reserved)).pipe(
    Effect.map((answer) => answer.split("\r\n\r\n")[1])
  );

const proxyWith = (names: Readonly<Record<string, readonly string[]>> = {}) =>
  proxyOf({
    resolver: Effect.succeed(
      Result.getOrThrow(Dns.makeStatic({ hosts: names }))
    ),
  });

const run = Effect.fnUntraced(function* run<A, E>(
  program: Effect.Effect<A, E, Scope.Scope>
) {
  return yield* Effect.scoped(program);
});

const nothingBlocked =
  "The network rules of this sandbox blocked no request.\n";

const notListed = (host: string, port: number) =>
  `${host}:${port} was blocked: ${host} is not on the allow-list\n`;

const Port = Schema.Int.check(Schema.isBetween({ maximum: 30, minimum: 1 }));

describe("the list of blocked hosts", () => {
  it.prop(
    "keeps the last 20 destinations, each once with its last reason, the newest last",
    [
      Schema.Array(
        Schema.Struct({ port: Port, reason: Schema.Literals(["a", "b"]) })
      ).check(Schema.isMinLength(40), Schema.isMaxLength(80)),
    ],
    ([requests]) => {
      let list: readonly Blocked[] = [];

      for (const { port, reason } of requests) {
        const destination = Host.hostPortFromStringUnsafe(
          `example.org:${port}`
        );

        list = addBlocked(list, new Blocked({ destination, reason }));
      }

      const last = new Map<number, string>();

      for (const { port, reason } of requests) {
        last.delete(port);

        last.set(port, reason);
      }

      return (
        list
          .map(({ destination, reason }) => `${destination.port} ${reason}`)
          .join(",") ===
        [...last]
          .slice(-20)
          .map(([port, reason]) => `${port} ${reason}`)
          .join(",")
      );
    }
  );

  it.live(
    "names each host that the rules of its own channel refused, and no host that failed for another reason",
    Effect.fnUntraced(function* namesEachHostThat() {
      const { before, first, second } = yield* run(
        Effect.gen(function* blockOnTwoChannels() {
          const closed = yield* closedPort;

          const proxy = yield* proxyWith({
            "inside.test": ["127.0.0.1"],
          });

          const one = yield* proxy.attach(
            policyOf("inside.test", "missing.test", "127.0.0.1"),
            tcp
          );

          const other = yield* proxy.attach(
            { ...policyOf(), allow: "all" },
            tcp
          );

          const atStart = yield* readBlocked(one.address);

          yield* exchange(one.address, connectRequest("example.org:443"));

          yield* exchange(one.address, getRequest("127.0.0.2"));

          yield* exchange(one.address, connectRequest("missing.test:443"));

          yield* exchange(one.address, connectRequest(`127.0.0.1:${closed}`));

          yield* exchange(one.address, connectRequest("example.org:443"));

          yield* exchange(one.address, "GET / HTTP/1.1\r\n\r\n");

          yield* exchange(other.address, connectRequest("inside.test:22"));

          yield* exchange(other.address, connectRequest("[::1]:22"));

          return {
            before: atStart,
            first: yield* readBlocked(one.address),
            second: yield* readBlocked(other.address),
          };
        })
      );

      expect(before).toBe(nothingBlocked);

      expect(first).toBe(
        `${notListed("127.0.0.2", 80)}${notListed("example.org", 443)}`
      );

      expect(second).toBe(
        [
          "inside.test:22 was blocked: inside.test resolves to 127.0.0.1, which is not a public address\n",
          "[::1]:22 was blocked: ::1 is not a public address\n",
        ].join("")
      );
    })
  );

  it.live(
    "is a page of the proxy that no lookup and no allow-list decides about, whatever the name resolves to",
    Effect.fnUntraced(function* isAPageOf() {
      const answers = yield* run(
        Effect.gen(function* askForPages() {
          const upstream = yield* recordingServer("HTTP/1.1 200 OK\r\n\r\nno");

          yield* upstream.answer;

          const proxy = yield* proxyWith({ [reserved]: ["127.0.0.1"] });

          const listed = yield* proxy.attach(
            policyOf(reserved, "127.0.0.1"),
            tcp
          );

          const closed = yield* proxy.attach(policyOf(), tcp);
          const open = yield* proxy.attach({ allow: "all" }, tcp);

          return {
            connects: yield* Effect.forEach([closed, open], ({ address }) =>
              requestStatus(address, connectRequest(`${reserved}:80`))
            ),
            answer: yield* exchange(closed.address, pageOf(reserved)),
            listed: yield* exchange(
              listed.address,
              pageOf(`${reserved}:${upstream.port}`)
            ),
            methods: yield* Effect.forEach(["POST", "HEAD"], (method) =>
              requestStatus(
                closed.address,
                `${method} http://${reserved}/blocked HTTP/1.1\r\n\r\n`
              )
            ),
            open: yield* exchange(
              open.address,
              pageOf(`${reserved.toUpperCase()}.`)
            ),
            others: yield* Effect.forEach(
              ["/", "/blocked/", "/blocked?a"],
              (path) =>
                requestStatus(closed.address, getRequest(reserved, path))
            ),
          };
        })
      );

      const page = [
        "HTTP/1.1 200 Ok",
        "Content-Type: text/plain; charset=utf-8",
        `Content-Length: ${nothingBlocked.length}`,
        "Connection: close",
        "",
        nothingBlocked,
      ].join("\r\n");

      expect(answers).toStrictEqual({
        answer: page,
        connects: [404, 404],
        listed: page,
        methods: [404, 404],
        open: page,
        others: [404, 404, 404],
      });
    })
  );

  it.live(
    "does not wait for onBlocked, and calls it once for each refused request",
    Effect.fnUntraced(function* doesNotWaitFor() {
      const result = yield* run(
        Effect.gen(function* neverReturn() {
          const calls = yield* Queue.unbounded<string>();

          const onBlocked: NonNullable<Policy["onBlocked"]> = ({
            destination,
          }) =>
            Queue.offer(calls, Host.formatHostPort(destination)).pipe(
              Effect.andThen(Effect.never)
            );

          const proxy = yield* proxyWith();

          const channel = yield* proxy.attach(
            { ...policyOf("missing.test"), onBlocked },
            tcp
          );

          const statuses = [
            yield* requestStatus(channel.address, connectRequest("a.test:1")),
            yield* requestStatus(
              channel.address,
              connectRequest("missing.test:1")
            ),
            yield* requestStatus(channel.address, connectRequest("a.test:1")),
          ];

          return {
            called: yield* Queue.takeN(calls, 2),
            more: yield* Queue.size(calls),
            statuses,
          };
        })
      );

      expect(result).toStrictEqual({
        called: ["a.test:1", "a.test:1"],
        more: 0,
        statuses: [403, 502, 403],
      });
    })
  );

  it.live(
    "stops calling onBlocked while 100 calls have not settled, and goes on when one has",
    Effect.fnUntraced(function* stopsCallingOnblockedWhile() {
      const result = yield* run(
        Effect.gen(function* flood() {
          const calls = yield* Queue.unbounded<string>();
          const settle = yield* Queue.unbounded<string>();

          const onBlocked: NonNullable<Policy["onBlocked"]> = ({
            destination,
          }) =>
            Queue.offer(calls, Host.formatHostPort(destination)).pipe(
              Effect.andThen(Queue.take(settle)),
              Effect.asVoid
            );

          const proxy = yield* proxyWith();

          const channel = yield* proxy.attach(
            { ...policyOf(), onBlocked },
            tcp
          );

          const block = (authority: string) =>
            requestStatus(channel.address, connectRequest(authority));

          const statuses = yield* Effect.forEach(
            Array.from({ length: 120 }, () => "a.test:1"),
            block,
            { concurrency: 10 }
          );

          const during = yield* Queue.clear(calls);

          yield* Queue.offer(settle, "one");

          yield* block("b.test:1").pipe(
            Effect.andThen(Queue.size(calls)),
            Effect.repeat({ until: (size) => size > 0 })
          );

          return {
            after: yield* Queue.clear(calls),
            during: during.length,
            refused: statuses.filter((status) => status === 403).length,
          };
        })
      );

      expect(result).toStrictEqual({
        after: ["b.test:1"],
        during: 100,
        refused: 120,
      });
    })
  );
});
