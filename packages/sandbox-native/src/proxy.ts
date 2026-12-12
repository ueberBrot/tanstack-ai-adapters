import * as NodeDns from "@effect/platform-node-shared/NodeDns";
import * as NodeSocketServer from "@effect/platform-node-shared/NodeSocketServer";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Dns from "effect/net/Dns";
import type * as NetAddress from "effect/net/NetAddress";
import * as RcRef from "effect/RcRef";
import * as Scope from "effect/Scope";
import type * as SocketServer from "effect/socket/SocketServer";

import { serveConnection } from "./connection.ts";
import type { Limits } from "./connection.ts";
import type { Policy } from "./policy.ts";
import {
  claimChannelPort,
  releasePort,
  reservePort,
} from "./reserved-ports.ts";

export type Listener =
  | { readonly _tag: "Tcp" }
  | { readonly _tag: "Unix"; readonly path: string };

export interface Channel {
  readonly address: NetAddress.SocketAddress;
}

export interface SharedProxy {
  readonly attach: (
    policy: Policy,
    listener: Listener
  ) => Effect.Effect<Channel, SocketServer.SocketServerError, Scope.Scope>;
}

export type Listen = (
  listener: Listener
) => Effect.Effect<
  SocketServer.SocketServer["Service"],
  SocketServer.SocketServerError,
  Scope.Scope
>;

export interface SharedProxyOptions {
  readonly limits?: Partial<Limits>;
  readonly listen?: Listen;
  readonly resolver?: Effect.Effect<Dns.Dns["Service"], never, Scope.Scope>;
}

const listenOnLoopback: Listen = (listener) =>
  NodeSocketServer.make(
    listener._tag === "Tcp"
      ? { allowHalfOpen: true, host: "127.0.0.1", port: 0 }
      : { allowHalfOpen: true, path: listener.path }
  );

const defaultLimits: Limits = {
  connectTimeout: "10 seconds",
  headTimeout: "10 seconds",
  maxHeadBytes: 16_384,
};

const holdPort = (port: number) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      reservePort(port);
    }),
    () =>
      Effect.sync(() => {
        releasePort(port);
      })
  );

const listenOnUnusedPort = (listen: Listen, listener: Listener) =>
  Effect.gen(function* listenOnce() {
    const scope = yield* Effect.scope;
    const passedOver = yield* Scope.fork(scope, "sequential");

    for (;;) {
      const attempt = yield* Scope.fork(scope, "sequential");
      const server = yield* listen(listener).pipe(Scope.provide(attempt));
      const { address } = server;

      if (
        address._tag === "UnixPathAddress" ||
        claimChannelPort(address.port)
      ) {
        yield* Scope.close(passedOver, Exit.void);

        return server;
      }

      yield* Scope.addFinalizer(passedOver, Scope.close(attempt, Exit.void));
    }
  });

export const makeSharedProxy = (options: SharedProxyOptions = {}) =>
  Effect.gen(function* startProxy() {
    const limits = { ...defaultLimits, ...options.limits };
    const listen = options.listen ?? listenOnLoopback;

    const running = yield* RcRef.make({
      acquire: (options.resolver ?? Effect.orDie(NodeDns.make())).pipe(
        Effect.map((dns) => ({ dns }))
      ),
    });

    return {
      attach: (policy, listener) =>
        Effect.gen(function* attach() {
          const { dns } = yield* RcRef.get(running);

          const server = yield* listenOnUnusedPort(listen, listener);

          const { address } = server;

          if (address._tag !== "UnixPathAddress") {
            yield* holdPort(address.port);
          }

          yield* Effect.forkScoped(
            server.run(serveConnection({ dns, limits, policy }))
          );

          return { address: server.address };
        }),
    } satisfies SharedProxy;
  });
