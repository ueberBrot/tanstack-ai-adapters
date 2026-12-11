import type * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Socket from "effect/socket/Socket";

import { Refusal } from "./refusal.ts";

/** Reads the next bytes from a socket, or `None` once the peer closed it. */
export type Pull = Effect.Effect<
  Option.Option<Arr.NonEmptyReadonlyArray<Uint8Array>>,
  Socket.SocketError
>;

interface ReceivedHead {
  readonly head: string;
  readonly rest: Uint8Array;
}

/**
 * Turns a socket's pull into a {@link Pull}, so that a close ends the bytes
 * instead of failing.
 *
 * @param pull - The socket's binary pull.
 * @returns The pull that yields `None` after a close.
 */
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

/**
 * Joins byte arrays into one.
 *
 * @param parts - The arrays in order.
 * @returns A new array with all their bytes.
 */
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

/**
 * Encodes text whose characters are all below U+0100 as one byte each.
 *
 * @param text - The text, such as a request head.
 * @returns The bytes.
 */
export const encodeLatin1 = (text: string) =>
  Uint8Array.from(text, (character) => character.codePointAt(0) ?? 0);

/**
 * Writes every byte from a pull to a writer until the pull ends.
 *
 * @param pull - The bytes to copy.
 * @param writer - Where to write them.
 * @returns An effect that completes when the source has closed.
 */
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
            : Effect.succeedSome({
                head: decodeLatin1(bytes.subarray(0, end)),
                rest: bytes.subarray(end + 4),
              });
        },
      })
    )
  );

/**
 * Reads a request head: every byte up to the first empty line.
 *
 * @param pull - The client's bytes.
 * @param maxHeadBytes - The largest head to accept.
 * @returns The head as Latin-1 text and the bytes after it, `None` when the
 *   client closed first, or a 431 refusal for a head that is too large.
 */
export const readHead = (pull: Pull, maxHeadBytes: number) =>
  readMore(pull, maxHeadBytes, new Uint8Array());
