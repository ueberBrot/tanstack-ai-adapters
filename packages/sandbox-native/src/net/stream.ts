import type * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Socket from "effect/socket/Socket";

import { Refusal } from "./refusal.ts";

export type Pull = Effect.Effect<
  Option.Option<Arr.NonEmptyReadonlyArray<Uint8Array>>,
  Socket.SocketError
>;

interface ReceivedHead {
  readonly head: string;
  readonly rest: Uint8Array;
}

export const untilClosed = (
  pull: Effect.Effect<Arr.NonEmptyReadonlyArray<Uint8Array>, Socket.SocketError>
) =>
  pull.pipe(
    Effect.map(Option.some),
    Effect.catchTag("SocketError", (socketError) =>
      socketError.reason._tag === "SocketCloseError"
        ? Effect.succeedNone
        : Effect.fail(socketError)
    )
  );

export const concatBytes = (parts: readonly Uint8Array[]) => {
  let length = 0;

  for (const part of parts) {
    length += part.length;
  }

  const joined = new Uint8Array(length);
  let offset = 0;

  for (const part of parts) {
    joined.set(part, offset);

    offset += part.length;
  }

  return joined;
};

export const encodeLatin1 = (text: string) =>
  Uint8Array.from(text, (character) => character.codePointAt(0) ?? 0);

export const copyAll: (
  pull: Pull,
  writer: Socket.Writer
) => Effect.Effect<void, Socket.SocketError> = (pull, writer) =>
  pull.pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (chunks) =>
          Effect.andThen(writer.writeAll(chunks), copyAll(pull, writer)),
      })
    )
  );

const decodeLatin1 = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => String.fromCodePoint(byte)).join("");

const endOfHead = (bytes: Uint8Array, from: number) => {
  for (let index = Math.max(0, from); index + 3 < bytes.length; index += 1) {
    if (
      bytes[index] === 13 &&
      bytes[index + 1] === 10 &&
      bytes[index + 2] === 13 &&
      bytes[index + 3] === 10
    ) {
      return index;
    }
  }

  return -1;
};

const splitAtHead = (bytes: Uint8Array, end: number) => ({
  head: decodeLatin1(bytes.subarray(0, end)),
  rest: bytes.subarray(end + 4),
});

const readMore: (
  pull: Pull,
  maxHeadBytes: number,
  received: Uint8Array
) => Effect.Effect<
  Option.Option<ReceivedHead>,
  Refusal | Socket.SocketError
> = (pull, maxHeadBytes, received) =>
  pull.pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeedNone,
        onSome: (chunks) => {
          const bytes = concatBytes([received, ...chunks]);
          const end = endOfHead(bytes, received.length - 3);
          const size = end === -1 ? bytes.length : end;

          if (size > maxHeadBytes) {
            return Effect.fail(
              new Refusal({
                reason: `The request head is larger than ${maxHeadBytes} bytes`,
                status: 431,
              })
            );
          }

          return end === -1
            ? readMore(pull, maxHeadBytes, bytes)
            : Effect.succeedSome(splitAtHead(bytes, end));
        },
      })
    )
  );

export const readHead = (
  pull: Pull,
  maxHeadBytes: number,
  received: Uint8Array = new Uint8Array()
) => {
  const end = endOfHead(received, 0);

  return end === -1
    ? readMore(pull, maxHeadBytes, received)
    : Effect.succeedSome(splitAtHead(received, end));
};
