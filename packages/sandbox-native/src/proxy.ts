import * as NodeDns from "@effect/platform-node-shared/NodeDns";
import * as NodeSocketServer from "@effect/platform-node-shared/NodeSocketServer";
import * as Effect from "effect/Effect";
import type * as Dns from "effect/net/Dns";
import type * as NetAddress from "effect/net/NetAddress";
import * as RcRef from "effect/RcRef";
import type * as Scope from "effect/Scope";
import type * as SocketServer from "effect/socket/SocketServer";

import { serveConnection } from "./connection.ts";
import type { Limits } from "./connection.ts";
import type { Policy } from "./policy.ts";

/**
 * Where a sandbox's channel listens: TCP on 127.0.0.1 with a free port (for
 * Seatbelt), or a Unix socket at a path (for Bubblewrap's relay).
 */
export type Listener =
  | { readonly _tag: "Tcp" }
  | { readonly _tag: "Unix"; readonly path: string };

/** A sandbox's own way into the proxy. */
export interface Channel {
  /** The address that the sandbox's commands send their requests to. */
  readonly address: NetAddress.SocketAddress;
}

/** One proxy that serves every sandbox of a provider. */
export interface SharedProxy {
  /**
   * Opens a channel for one sandbox. The proxy applies `policy` to every
   * request that arrives on this channel, and to no other request. The sandbox
   * counts as a user of the proxy until the scope closes, which also closes
   * the channel and its connections.
   */
  readonly attach: (
    policy: Policy,
    listener: Listener
  ) => Effect.Effect<Channel, SocketServer.SocketServerError, Scope.Scope>;
}

/** Options for {@link makeSharedProxy}. */
export interface SharedProxyOptions {
  /** Overrides some of the bounds on client connections. */
  readonly limits?: Partial<Limits>;
  /** Creates the resolver that the proxy uses while it runs. */
  readonly resolver?: Effect.Effect<Dns.Dns["Service"], never, Scope.Scope>;
}

const defaultLimits: Limits = {
  connectTimeout: "10 seconds",
  headTimeout: "10 seconds",
  maxHeadBytes: 16_384,
};

/**
 * Creates the shared proxy. It starts when the first sandbox attaches and
 * stops when the last one detaches, so it runs while any sandbox is being
 * created or is live. It learns which sandbox sent a request from the channel
 * the request arrives on, never from the request itself.
 *
 * @param options - Limits and the resolver.
 * @returns The proxy, which lives as long as the scope.
 */
export const makeSharedProxy = (options: SharedProxyOptions = {}) =>
  Effect.gen(function* startProxy() {
    const limits = { ...defaultLimits, ...options.limits };

    const running = yield* RcRef.make({
      acquire: (options.resolver ?? Effect.orDie(NodeDns.make())).pipe(
        Effect.map((dns) => ({ dns }))
      ),
    });

    return {
      attach: (policy, listener) =>
        Effect.gen(function* attach() {
          const { dns } = yield* RcRef.get(running);

          const server = yield* NodeSocketServer.make(
            listener._tag === "Tcp"
              ? { allowHalfOpen: true, host: "127.0.0.1", port: 0 }
              : { allowHalfOpen: true, path: listener.path }
          );

          yield* Effect.forkScoped(
            server.run(serveConnection({ dns, limits, policy }))
          );

          return { address: server.address };
        }),
    } satisfies SharedProxy;
  });
