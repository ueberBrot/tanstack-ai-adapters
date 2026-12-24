import * as Effect from "effect/Effect";
import type * as Exit from "effect/Exit";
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
