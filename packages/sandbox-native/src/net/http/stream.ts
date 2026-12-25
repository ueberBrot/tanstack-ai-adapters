import type * as Arr from "effect/Array";
import * as Bytes from "effect/Bytes";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Pull from "effect/Pull";
import type * as Socket from "effect/socket/Socket";

import { Refusal } from "./refusal.ts";
import type { ByteWriter } from "./writer.ts";

export type BytePull = Pull.Pull<
  Arr.NonEmptyReadonlyArray<Uint8Array>,
  Socket.SocketError
>;

interface ReceivedHead {
  readonly head: string;
  readonly rest: Uint8Array;
}

export const untilClosed: (
  pull: Effect.Effect<Pull.Success<BytePull>, Socket.SocketError>
) => BytePull = Effect.catchReason("SocketError", "SocketCloseError", () =>
  Cause.done()
);

export const encodeLatin1 = (text: string) =>
  Uint8Array.from(text, (character) => character.codePointAt(0) ?? 0);

export const copyAll = <E>(pull: BytePull, writer: ByteWriter<E>) =>
  pull.pipe(
    Effect.flatMap((chunks) => writer.writeAll(chunks)),
    Effect.forever,
    Pull.catchDone(() => Effect.void)
  );

export const discardAll = (pull: BytePull) =>
  pull.pipe(
    Effect.forever,
    Pull.catchDone(() => Effect.void)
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
  pull: BytePull,
  maxHeadBytes: number,
  received: Uint8Array
) => Effect.Effect<
  Option.Option<ReceivedHead>,
  Refusal | Socket.SocketError
> = (pull, maxHeadBytes, received) =>
  pull.pipe(
    Effect.flatMap((chunks) => {
      const bytes = Bytes.concat([received, ...chunks]);
      const end = endOfHead(bytes, received.length - 3);
      const size = end === -1 ? bytes.length : end;

      if (size > maxHeadBytes) {
        return Effect.fail(
          new Refusal({
            reason: `The request head is larger than ${maxHeadBytes} bytes`,
            status: "RequestHeaderFieldsTooLarge",
          })
        );
      }

      return end === -1
        ? readMore(pull, maxHeadBytes, bytes)
        : Effect.succeedSome(splitAtHead(bytes, end));
    }),
    Pull.catchDone(() => Effect.succeedNone)
  );

export const readHead = (
  pull: BytePull,
  maxHeadBytes: number,
  received: Uint8Array = new Uint8Array()
) => {
  const end = endOfHead(received, 0);

  return end === -1
    ? readMore(pull, maxHeadBytes, received)
    : Effect.succeedSome(splitAtHead(received, end));
};
