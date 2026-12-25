import * as NodeSocket from "@effect/platform-node-shared/NodeSocket";
import * as NodeSocketServer from "@effect/platform-node-shared/NodeSocketServer";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import type * as Socket from "effect/socket/Socket";
import type * as SocketServer from "effect/socket/SocketServer";

import { publishedPorts, reservedPorts } from "./reservedPorts.ts";

export type Listener =
  | { readonly _tag: "Tcp" }
  | { readonly _tag: "Unix"; readonly path: string };

export const Listeners = Data.taggedEnum<Listener>();

export type Listen = (
  listener: Listener
) => Effect.Effect<
  SocketServer.SocketServer["Service"],
  SocketServer.SocketServerError,
  Scope.Scope
>;

type Connection = NodeSocket.NetSocket["Service"];

const closed = (connection: Connection) =>
  Effect.callback<boolean>((resume) => {
    const onClose = () => {
      resume(Effect.succeed(true));
    };

    if (connection.closed) {
      onClose();
    } else {
      connection.once("close", onClose);
    }

    return Effect.sync(() => {
      connection.off("close", onClose);
    });
  });

export const connectionClosed = Effect.serviceOption(NodeSocket.NetSocket).pipe(
  Effect.map(Option.map(closed)),
  Effect.flatMap(Effect.transposeOption),
  Effect.asVoid
);

const destroyConnection = Effect.serviceOption(NodeSocket.NetSocket).pipe(
  Effect.map(Option.map((connection) => connection.destroy())),
  Effect.asVoid
);

const servesToTheEnd =
  <A, E, R>(
    open: Semaphore.Semaphore,
    handler: (socket: Socket.Socket) => Effect.Effect<A, E, R>
  ) =>
  (socket: Socket.Socket) =>
    handler(socket).pipe(
      Effect.andThen(connectionClosed),
      Effect.onInterrupt(() => destroyConnection),
      Semaphore.withPermitsIfAvailable(open, 1),
      Effect.tap(
        Option.match({
          onNone: () => destroyConnection,
          onSome: () => Effect.void,
        })
      )
    );

const mostConnections = 512;

export const listenOnLoopback: Listen = Effect.fnUntraced(
  function* listenAndLimit(listener) {
    const { address, run } = yield* NodeSocketServer.make(
      Listeners.$is("Tcp")(listener)
        ? { allowHalfOpen: true, host: "127.0.0.1", port: 0 }
        : { allowHalfOpen: true, path: listener.path }
    );

    const open = yield* Semaphore.make(mostConnections);

    return {
      run: (handler) => run(servesToTheEnd(open, handler)),
      address,
    };
  }
);

export const holdPort = (port: number, socket: Scope.Scope) =>
  Effect.sync(() => {
    const isFree = !publishedPorts.has(port);

    if (isFree) {
      reservedPorts.add(port);
    }

    return isFree;
  }).pipe(
    Effect.tap((isHeld) =>
      isHeld
        ? Scope.addFinalizer(
            socket,
            Effect.sync(() => {
              reservedPorts.delete(port);
            })
          )
        : Effect.void
    )
  );
