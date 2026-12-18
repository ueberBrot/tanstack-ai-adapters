import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Dns from "effect/net/Dns";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";

import { Listeners, makeSharedProxy } from "../../src/net/sharedProxy.ts";
import {
  connectRequest,
  echoServer,
  openClient,
  policyOf,
} from "./sharedProxy.test-utils.ts";

const openSockets = () =>
  process
    .getActiveResourcesInfo()
    .filter((resource) => resource === "TCPSocketWrap").length;

const run = async <A, E>(
  program: Effect.Effect<A, E, FileSystem.FileSystem | Scope.Scope>
) =>
  await Effect.runPromise(
    program.pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer))
  );

describe("connection attempts, alone in this file because it counts every socket of the process", () => {
  it("closes a connection attempt that timed out at once", async () => {
    const opened = await run(
      Effect.gen(function* retryAfterTimeout() {
        const echo = yield* echoServer;

        const proxy = yield* makeSharedProxy({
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

        return {
          direct: yield* socketsOpenedBy("direct.test"),
          retried: yield* socketsOpenedBy("retried.test"),
        };
      })
    );

    expect(opened.retried).toBe(opened.direct);
  });
});
