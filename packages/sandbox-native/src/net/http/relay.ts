import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";
import * as Socket from "effect/socket/Socket";

import { copyAll } from "./stream.ts";
import type { BytePull } from "./stream.ts";

export const relay = Effect.fnUntraced(function* relayOneWay(
  pull: BytePull,
  to: Socket.Socket,
  first: string | Uint8Array
) {
  const writer = yield* to.writer;

  if (first.length > 0) {
    yield* writer.write(first);
  }

  yield* copyAll(pull, writer);
}, Effect.scoped);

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
  { reader, writer }: Socket.Socket,
  duration: Duration.Input
) => {
  const inTime = Effect.timeoutOrElse({
    duration,
    orElse: () =>
      Effect.fail(
        new Socket.SocketError({
          reason: new Socket.SocketWriteError({
            cause: new Error("The other side takes no more bytes"),
          }),
        })
      ),
  });

  return Socket.make({
    writer: writer.pipe(
      Effect.map(({ write, writeAll }) => ({
        write: (chunk) => inTime(write(chunk)),
        writeAll: (chunks) => inTime(writeAll(chunks)),
      }))
    ),
    reader,
  });
};

export const arrivals = Effect.fnUntraced(function* arrivals(
  idleTimeout: Duration.Input
) {
  const pulls = yield* Ref.make(0);
  const count = Ref.update(pulls, (before) => before + 1);

  return {
    counted: (pull: BytePull) => Effect.tap(pull, () => count),
    untilIdle: Effect.gen(function* isIdle() {
      const before = yield* Ref.get(pulls);

      yield* Effect.sleep(idleTimeout);

      return before === (yield* Ref.get(pulls));
    }).pipe(Effect.repeat({ until: (idle) => idle })),
  };
});
