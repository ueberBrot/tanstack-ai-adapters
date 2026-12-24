import * as NodeSocket from "@effect/platform-node-shared/NodeSocket";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Socket from "effect/socket/Socket";
import type * as SocketServer from "effect/socket/SocketServer";

import { ProbeUnanswered } from "./ProbeUnanswered.ts";

export const endConnection = (connection: Socket.Socket) =>
  Effect.scoped(Socket.readerBytes(connection));

const connectOnce = (address: NetAddress.SocketAddress) =>
  NodeSocket.makeNet(
    NetAddress.isUnixPathAddress(address)
      ? { path: address.path }
      : { host: "127.0.0.1", port: address.port }
  ).pipe(Effect.flatMap(Socket.readerBytes), Effect.flatten, Effect.scoped);

export const letProcessExit = Effect.fnUntraced(
  function* unrefServer(
    { address, run }: SocketServer.SocketServer["Service"],
    keepsProcessAlive: string
  ) {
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
        `${keepsProcessAlive}, because the connections of its server do not tell their server`
      );
    }
  },
  Effect.unwrapReason("SocketError"),
  (unreffed, _server, keepsProcessAlive) =>
    Effect.catchCause(unreffed, (cause) =>
      Cause.hasInterrupts(cause)
        ? Effect.interrupt
        : Effect.logWarning(
            `${keepsProcessAlive}, because it could not probe its own server`,
            cause
          )
    ),
  Effect.scoped
);
