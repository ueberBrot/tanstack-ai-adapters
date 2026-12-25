import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import type * as Socket from "effect/socket/Socket";
import type * as SocketServer from "effect/socket/SocketServer";

import { endConnection } from "./letProcessExit.ts";
import { connectionClosed } from "./listener.ts";

const mostConnections = 512;

export const limitConnections = Effect.fnUntraced(function* limitServer(
  server: SocketServer.SocketServer["Service"]
) {
  const open = yield* Semaphore.make(mostConnections);

  return {
    ...server,
    run: <R, E, A>(
      handler: (socket: Socket.Socket) => Effect.Effect<A, E, R>
    ) =>
      server.run((socket) =>
        handler(socket).pipe(
          Effect.andThen(connectionClosed),
          Semaphore.withPermitsIfAvailable(open, 1),
          Effect.flatMap(
            Option.match({
              onNone: () => endConnection(socket),
              onSome: () => Effect.void,
            })
          )
        )
      ),
  };
});
