import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Dns from "effect/net/Dns";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";

import { Listeners } from "../../src/net/sharedProxy.ts";
import {
  connectRequest,
  echoServer,
  openClient,
  policyOf,
  proxyOf,
} from "./sharedProxy.test-utils.ts";

const openSockets = () =>
  process
    .getActiveResourcesInfo()
    .filter((resource) => resource === "TCPSocketWrap").length;

describe("connection attempts, alone in this file because it counts every socket of the process", () => {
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

      yield* Effect.sync(openSockets).pipe(
        Effect.repeat({
          schedule: Schedule.spaced("1 millis"),
          until: (open) => open === 0,
        })
      );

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
});
