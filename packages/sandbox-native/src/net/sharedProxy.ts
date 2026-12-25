import * as NodeDns from "@effect/platform-node-shared/NodeDns";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import type * as Dns from "effect/net/Dns";
import * as NetAddress from "effect/net/NetAddress";
import * as RcRef from "effect/RcRef";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import type * as SocketServer from "effect/socket/SocketServer";

import { addBlocked } from "./blocked.ts";
import type { Blocked } from "./blocked.ts";
import { serveConnection } from "./connection.ts";
import type { Limits } from "./connection.ts";
import { endConnection, letProcessExit } from "./letProcessExit.ts";
import { limitConnections } from "./limitConnections.ts";
import { holdPort, listenOnLoopback } from "./listener.ts";
import type { Listen, Listener } from "./listener.ts";
import type { Policy } from "./policy/policy.ts";

interface Channel {
  readonly address: NetAddress.SocketAddress;
}

export interface SharedProxyOptions {
  readonly limits?: Partial<Limits>;
  readonly listen?: Listen;
  readonly resolver?: Effect.Effect<Dns.Dns["Service"], never, Scope.Scope>;
}

const defaultLimits: Limits = {
  connectTimeout: "10 seconds",
  headTimeout: "10 seconds",
  idleTimeout: "5 minutes",
  maxHeadBytes: 16_384,
};

const closedPortsKept = 64;

const keepsProcessAlive = `The proxy keeps your process alive until you destroy the sandbox, and on macOS until ${closedPortsKept} more sandboxes of the provider are destroyed after it`;

const closeScope = (scope: Scope.Closeable) => Scope.close(scope, Exit.void);

type KeptOpen = Ref.Ref<readonly Scope.Closeable[]>;

const keepPortAfterClose = Effect.fnUntraced(function* keepPort(
  keptOpen: KeptOpen,
  server: SocketServer.SocketServer["Service"],
  socket: Scope.Closeable
) {
  yield* Effect.forkIn(server.run(endConnection), socket);

  const released = yield* Ref.modify(keptOpen, (kept) => {
    const next = [...kept, socket];

    return [
      next.slice(0, -closedPortsKept),
      next.slice(-closedPortsKept),
    ] as const;
  });

  yield* Effect.forEach(released, closeScope, { discard: true });
});

interface ProxyState {
  readonly keptOpen: KeptOpen;
  readonly limits: Limits;
  readonly listen: Listen;
  readonly proxyScope: Scope.Scope;
  readonly running: RcRef.RcRef<{ readonly dns: Dns.Dns["Service"] }>;
}

const onBlockedCalls = 100;

const blockedList = Effect.fnUntraced(function* blockedList({
  emitBlocked = () => Effect.void,
  onBlocked = () => Effect.void,
}: Policy) {
  const channel = yield* Effect.scope;
  const list = yield* Ref.make<readonly Blocked[]>([]);
  const calls = yield* Semaphore.make(onBlockedCalls);

  return {
    blocked: Ref.get(list),
    report: (blocked: Blocked) =>
      Ref.update(list, (before) => addBlocked(before, blocked)).pipe(
        Effect.andThen(emitBlocked(blocked)),
        Effect.andThen(
          Semaphore.withPermitsIfAvailable(calls, 1, onBlocked(blocked)).pipe(
            Effect.forkIn(channel)
          )
        ),
        Effect.asVoid
      ),
  };
});

const openServer = Effect.fnUntraced(function* openOnFreePort(
  { listen, proxyScope }: ProxyState,
  listener: Listener
) {
  const socket = yield* Scope.fork(proxyScope, "sequential");

  const server = yield* listen(listener).pipe(
    Effect.flatMap(limitConnections),
    Scope.provide(socket),
    Effect.onError(() => closeScope(socket))
  );

  const { address } = server;

  const isHeld =
    NetAddress.isUnixPathAddress(address) ||
    (yield* holdPort(address.port, socket));

  if (!isHeld) {
    yield* closeScope(socket);
  }

  return { isHeld, server, socket };
});

const attachChannel = Effect.fnUntraced(function* attach(
  state: ProxyState,
  policy: Policy,
  listener: Listener
) {
  const { keptOpen, limits, running } = state;
  const { dns } = yield* RcRef.get(running);

  const { server, socket } = yield* openServer(state, listener).pipe(
    Effect.repeat({ until: ({ isHeld }) => isHeld })
  );

  const { address } = server;

  yield* Effect.addFinalizer(() =>
    NetAddress.isUnixPathAddress(address)
      ? closeScope(socket)
      : keepPortAfterClose(keptOpen, server, socket)
  );

  yield* letProcessExit(server, keepsProcessAlive);

  const { blocked, report } = yield* blockedList(policy);

  yield* Effect.forkScoped(
    server.run(serveConnection({ blocked, dns, limits, policy, report }))
  );

  return { address };
});

const makeSharedProxy = Effect.fnUntraced(function* startProxy(
  options: SharedProxyOptions
) {
  const state: ProxyState = {
    keptOpen: yield* Ref.make<readonly Scope.Closeable[]>([]),
    limits: { ...defaultLimits, ...options.limits },
    listen: options.listen ?? listenOnLoopback,
    proxyScope: yield* Effect.scope,
    running: yield* RcRef.make({
      acquire: (options.resolver ?? Effect.orDie(NodeDns.make())).pipe(
        Effect.map((dns) => ({ dns }))
      ),
    }),
  };

  return {
    attach: (policy, listener) => attachChannel(state, policy, listener),
  } satisfies SharedProxy["Service"];
});

export class SharedProxy extends Context.Service<
  SharedProxy,
  {
    readonly attach: (
      policy: Policy,
      listener: Listener
    ) => Effect.Effect<Channel, SocketServer.SocketServerError, Scope.Scope>;
  }
>()("@ueberbrot/tanstack-ai-sandbox-native/net/SharedProxy") {
  static readonly layerWith = (options: SharedProxyOptions) =>
    Layer.effect(SharedProxy, makeSharedProxy(options));

  static readonly layer = SharedProxy.layerWith({});
}
