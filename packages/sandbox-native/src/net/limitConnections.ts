import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import type * as Socket from "effect/socket/Socket";
import type * as SocketServer from "effect/socket/SocketServer";

import { endConnection } from "./letProcessExit.ts";
import { connectionClosed } from "./listener.ts";

const mostConnections = 512;

const servesUpTo =
  <A, E, R>(
    open: Semaphore.Semaphore,
    handler: (socket: Socket.Socket) => Effect.Effect<A, E, R>
  ) =>
  (socket: Socket.Socket) =>
    handler(socket).pipe(
      Effect.andThen(connectionClosed),
      Semaphore.withPermitsIfAvailable(open, 1),
      Effect.tap(
        Option.match({
          onNone: () => endConnection(socket),
          onSome: () => Effect.void,
        })
      )
    );

export const limitConnections = Effect.fnUntraced(function* limitServer({
  address,
  run,
}: SocketServer.SocketServer["Service"]) {
  const open = yield* Semaphore.make(mostConnections);

  return {
    run: (handler) => run(servesUpTo(open, handler)),
    address,
  } satisfies SocketServer.SocketServer["Service"];
});
