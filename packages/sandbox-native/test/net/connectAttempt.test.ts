import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Dns from "effect/net/Dns";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";

import { Listeners } from "../../src/net/listener.ts";
import {
  connectRequest,
  echoServer,
  openClient,
  policyOf,
  proxyInScope,
  proxyOf,
  sendUntilStuck,
  unreadServer,
} from "./sharedProxy.test-utils.ts";

const openSockets = () =>
  process
    .getActiveResourcesInfo()
    .filter((resource) => resource === "TCPSocketWrap").length;

const socketsReach = (count: number) =>
  Effect.sync(openSockets).pipe(
    Effect.repeat({
      schedule: Schedule.spaced("1 millis"),
      until: (open) => open === count,
    })
  );

describe("sockets of the proxy, alone in this file because it counts every socket of the process", () => {
  it.live(
    "closes a connection attempt that timed out at once",
    Effect.fnUntraced(function* closesAConnectionAttempt() {
      const echo = yield* echoServer;

      const proxy = yield* proxyOf({
        limits: { connectTimeout: "200 millis" },
        resolver: Effect.succeed(
          Result.getOrThrow(
            Dns.makeStatic({
              hosts: {
                "direct.test": ["127.0.0.1"],
                "retried.test": ["192.0.2.1", "127.0.0.1"],
              },
            })
          )
        ),
      });

      const channel = yield* proxy.attach(
        policyOf("direct.test", "retried.test", "127.0.0.1", "192.0.2.1"),
        Listeners.Tcp()
      );

      yield* socketsReach(0);

      const socketsOpenedBy = (host: string) =>
        Effect.gen(function* openTunnel() {
          const before = openSockets();
          const client = yield* openClient(channel.address);

          yield* client.send(connectRequest(`${host}:${echo}`));

          yield* client.readHead;

          yield* client.send("ping");

          yield* client.readUntil((text) => text.endsWith("ping"));

          return openSockets() - before;
        });

      const opened = {
        direct: yield* socketsOpenedBy("direct.test"),
        retried: yield* socketsOpenedBy("retried.test"),
      };

      expect(opened.retried).toBe(opened.direct);
    }, Effect.provide(NodeFileSystem.layer))
  );

  it.live(
    "closes the connection to a server that answered without reading the whole body",
    Effect.fnUntraced(function* closesAnUnreadUpload() {
      const server = yield* unreadServer(
        "HTTP/1.1 413 Content Too Large\r\nContent-Length: 0\r\n\r\n"
      );

      yield* socketsReach(0);

      const answer = yield* Effect.scoped(
        Effect.gen(function* uploadUnread() {
          const proxy = yield* proxyInScope;

          const channel = yield* proxy.attach(
            policyOf("127.0.0.1"),
            Listeners.Tcp()
          );

          const client = yield* openClient(channel.address);

          yield* client.send(
            `POST http://127.0.0.1:${server.port}/ HTTP/1.1\r\nContent-Length: 1000000000000\r\n\r\n`
          );

          yield* sendUntilStuck(client);

          yield* server.answer;

          return yield* client.readAll;
        })
      );

      const endOfTheServer = yield* Effect.timeoutOption(
        socketsReach(1),
        "2 seconds"
      );

      expect(answer).toMatch(/^HTTP\/1\.1 413 /u);
      expect(endOfTheServer).toStrictEqual(Option.some(1));
    }, Effect.provide(NodeFileSystem.layer))
  );
});
