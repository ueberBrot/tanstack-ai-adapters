import * as NodeDns from "@effect/platform-node-shared/NodeDns";
import * as NodeSocket from "@effect/platform-node-shared/NodeSocket";
import * as NodeSocketServer from "@effect/platform-node-shared/NodeSocketServer";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import type * as Dns from "effect/net/Dns";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as RcRef from "effect/RcRef";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Socket from "effect/socket/Socket";
import type * as SocketServer from "effect/socket/SocketServer";

import { addBlocked } from "./blocked.ts";
import type { Blocked } from "./blocked.ts";
import { serveConnection } from "./connection.ts";
import type { Limits } from "./connection.ts";
import type { Policy } from "./policy/policy.ts";
import { ProbeUnanswered } from "./ProbeUnanswered.ts";
import { reservedPorts } from "./reservedPorts.ts";

export type Listener =
  | { readonly _tag: "Tcp" }
  | { readonly _tag: "Unix"; readonly path: string };

export const Listeners = Data.taggedEnum<Listener>();

interface Channel {
  readonly address: NetAddress.SocketAddress;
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
    Listeners.$is("Tcp")(listener)
      ? { allowHalfOpen: true, host: "127.0.0.1", port: 0 }
      : { allowHalfOpen: true, path: listener.path }
  );

const defaultLimits: Limits = {
  connectTimeout: "10 seconds",
  headTimeout: "10 seconds",
  idleTimeout: "5 minutes",
  maxHeadBytes: 16_384,
};

const holdPort = (port: number, socket: Scope.Closeable) =>
  Effect.sync(() => {
    reservedPorts.add(port);
  }).pipe(
    Effect.andThen(
      Scope.addFinalizer(
        socket,
        Effect.sync(() => {
          reservedPorts.delete(port);
        })
      )
    )
  );

const closedPortsKept = 64;

const keepsProcessAlive = (reason: string) =>
  `The proxy keeps your process alive until you destroy the sandbox, and on macOS until ${closedPortsKept} more sandboxes of the provider are destroyed after it, because ${reason}`;

const endConnection = (connection: Socket.Socket) =>
  Effect.scoped(Socket.readerBytes(connection));

const connectOnce = (address: NetAddress.SocketAddress) =>
  NodeSocket.makeNet(
    NetAddress.isUnixPathAddress(address)
      ? { path: address.path }
      : { host: "127.0.0.1", port: address.port }
  ).pipe(Effect.flatMap(Socket.readerBytes), Effect.flatten, Effect.scoped);

const letProcessExit = Effect.fnUntraced(
  function* unrefServer({
    address,
    run,
  }: SocketServer.SocketServer["Service"]) {
    const isUnreffed = yield* Deferred.make<
      boolean,
      ProbeUnanswered | Socket.SocketError
    >();

    const unref = Effect.serviceOption(NodeSocket.NetSocket).pipe(
      Effect.map(
        Option.flatMapNullishOr((connection) => connection.server?.unref())
      ),
      Effect.flatMap((server) =>
        Deferred.succeed(isUnreffed, Option.isSome(server))
      )
    );

    yield* Effect.forkScoped(
      run((connection) => Effect.andThen(unref, endConnection(connection)))
    );

    yield* connectOnce(address).pipe(
      Effect.onExit(
        Exit.match({
          onFailure: (cause) => Deferred.failCause(isUnreffed, cause),
          onSuccess: () =>
            Deferred.fail(
              isUnreffed,
              new ProbeUnanswered({
                message: "its server ended the probe before a handler ran",
              })
            ),
        })
      ),
      Effect.forkScoped
    );

    if (!(yield* Deferred.await(isUnreffed))) {
      yield* Effect.logWarning(
        keepsProcessAlive(
          "the connections of its server do not tell their server"
        )
      );
    }
  },
  Effect.unwrapReason("SocketError"),
  Effect.catchCause((cause) =>
    Cause.hasInterrupts(cause)
      ? Effect.interrupt
      : Effect.logWarning(
          keepsProcessAlive("it could not probe its own server"),
          cause
        )
  ),
  Effect.scoped
);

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

const attachChannel = Effect.fnUntraced(function* attach(
  { keptOpen, limits, listen, proxyScope, running }: ProxyState,
  policy: Policy,
  listener: Listener
) {
  const { dns } = yield* RcRef.get(running);

  const socket = yield* Scope.fork(proxyScope, "sequential");

  const server = yield* listen(listener).pipe(
    Scope.provide(socket),
    Effect.onError(() => closeScope(socket))
  );

  const { address } = server;

  if (NetAddress.isUnixPathAddress(address)) {
    yield* Effect.addFinalizer(() => closeScope(socket));
  } else {
    yield* holdPort(address.port, socket);

    yield* Effect.addFinalizer(() =>
      keepPortAfterClose(keptOpen, server, socket)
    );
  }

  yield* letProcessExit(server);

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
