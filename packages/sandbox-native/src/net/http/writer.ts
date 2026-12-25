import type * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Exit from "effect/Exit";
import type * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";

import { Refusal } from "./refusal.ts";

export interface ByteWriter<E> {
  readonly write: (chunk: string | Uint8Array) => Effect.Effect<void, E>;
  readonly writeAll: (
    chunks: Arr.NonEmptyReadonlyArray<string | Uint8Array>
  ) => Effect.Effect<void, E>;
}

export interface Destination<E> {
  readonly writer: Effect.Effect<
    ByteWriter<E>,
    Socket.SocketError,
    Scope.Scope
  >;
}

export const writerClosedWhen = (
  socket: Socket.Socket,
  isAborted: (exit: Exit.Exit<unknown, unknown>) => boolean
) =>
  Effect.tap(socket.writer, (writer) =>
    Effect.addFinalizer((exit) =>
      isAborted(exit)
        ? Effect.ignore(writer.write(new Socket.CloseEvent()))
        : Effect.void
    )
  );

export const writesWithin = (
  socket: Socket.Socket,
  duration: Duration.Input
) => {
  const inTime = Effect.timeoutOrElse({
    duration,
    orElse: () =>
      Effect.fail(
        new Refusal({
          reason: `The server took no more bytes for ${Duration.format(Duration.fromInputUnsafe(duration))}`,
          status: "GatewayTimeout",
        })
      ),
  });

  return {
    writer: socket.writer.pipe(
      Effect.map(({ write, writeAll }) => ({
        write: (chunk) => inTime(write(chunk)),
        writeAll: (chunks) => inTime(writeAll(chunks)),
      }))
    ),
  } satisfies Destination<Refusal | Socket.SocketError>;
};
