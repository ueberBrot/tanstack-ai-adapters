import * as Result from "effect/Result";

import { Refusal } from "./refusal.ts";

/** How a request marks the end of its body. */
export type BodyFraming =
  | { readonly _tag: "Chunked" }
  | { readonly _tag: "Length"; readonly length: number };

/**
 * Where the proxy is in a request body. `Data` counts down the bytes of a
 * `Content-Length` body or of one chunk. The other states walk the chunked
 * coding one byte at a time, and `Literal` waits for one exact byte, such as
 * the line feed after a carriage return.
 */
export type BodyState =
  | {
      readonly _tag: "Data";
      readonly chunked: boolean;
      readonly remaining: number;
    }
  | { readonly _tag: "Done" }
  | { readonly _tag: "Extension"; readonly size: number }
  | { readonly _tag: "LineStart" }
  | {
      readonly _tag: "Literal";
      readonly byte: number;
      readonly next: BodyState;
    }
  | { readonly _tag: "Size"; readonly digits: number; readonly size: number }
  | { readonly _tag: "Trailer" }
  | { readonly _tag: "Whitespace"; readonly size: number };

/** How far some bytes moved a request body. */
export interface BodyProgress {
  /** How many leading bytes belong to the body. */
  readonly length: number;
  /** Where the body stands after them. */
  readonly state: BodyState;
}

type Step = BodyState | undefined;

type LineState = Exclude<BodyState, { readonly _tag: "Data" | "Done" }>;

const carriageReturn = 13;

const lineFeed = 10;

const semicolon = 59;

const largestSize = 2 ** 48;

const isWhitespace = (byte: number) => byte === 32 || byte === 9;

const isFieldByte = (byte: number) =>
  byte === 9 || (byte >= 32 && byte !== 127);

const hexValue = (byte: number) => {
  if (byte >= 48 && byte <= 57) {
    return byte - 48;
  }

  const lower = byte >= 65 && byte <= 70 ? byte + 32 : byte;

  return lower >= 97 && lower <= 102 ? lower - 87 : undefined;
};

const lineEnd: (next: BodyState) => BodyState = (next) => ({
  _tag: "Literal",
  byte: lineFeed,
  next,
});

const chunkStart: BodyState = { _tag: "Size", digits: 0, size: 0 };

const afterChunk: BodyState = {
  _tag: "Literal",
  byte: carriageReturn,
  next: lineEnd(chunkStart),
};

const afterSizeLine: (size: number) => BodyState = (size) =>
  lineEnd(
    size === 0
      ? { _tag: "LineStart" }
      : { _tag: "Data", chunked: true, remaining: size }
  );

const lineByte: (byte: number, stay: BodyState, onCr: BodyState) => Step = (
  byte,
  stay,
  onCr
) => {
  if (byte === carriageReturn) {
    return onCr;
  }

  return isFieldByte(byte) ? stay : undefined;
};

const afterSize: (size: number, byte: number) => Step = (size, byte) => {
  if (byte === semicolon) {
    return { _tag: "Extension", size };
  }

  if (isWhitespace(byte)) {
    return { _tag: "Whitespace", size };
  }

  return byte === carriageReturn ? afterSizeLine(size) : undefined;
};

const readSize: (digits: number, size: number, byte: number) => Step = (
  digits,
  size,
  byte
) => {
  const digit = hexValue(byte);

  if (digit === undefined) {
    return digits === 0 ? undefined : afterSize(size, byte);
  }

  return size >= largestSize
    ? undefined
    : { _tag: "Size", digits: digits + 1, size: size * 16 + digit };
};

const afterWhitespace: (size: number, byte: number) => Step = (size, byte) => {
  if (byte === semicolon) {
    return { _tag: "Extension", size };
  }

  return isWhitespace(byte) ? { _tag: "Whitespace", size } : undefined;
};

const step: (state: LineState, byte: number) => Step = (state, byte) => {
  switch (state._tag) {
    case "Size": {
      return readSize(state.digits, state.size, byte);
    }

    case "Whitespace": {
      return afterWhitespace(state.size, byte);
    }

    case "Extension": {
      return lineByte(byte, state, afterSizeLine(state.size));
    }

    case "LineStart": {
      return lineByte(byte, { _tag: "Trailer" }, lineEnd({ _tag: "Done" }));
    }

    case "Trailer": {
      return lineByte(byte, state, lineEnd({ _tag: "LineStart" }));
    }

    case "Literal": {
      return byte === state.byte ? state.next : undefined;
    }

    default: {
      return state satisfies never;
    }
  }
};

const takeData = (chunked: boolean, remaining: number, available: number) => {
  const taken = Math.min(remaining, available);
  const left = remaining - taken;
  const done: BodyState = { _tag: "Done" };

  if (left > 0) {
    return { taken, next: { _tag: "Data", remaining: left, chunked } as const };
  }

  return { next: chunked ? afterChunk : done, taken };
};

const malformed = new Refusal({
  reason: "The chunked request body is malformed",
  status: 400,
});

/**
 * The state at the first byte of a request body.
 *
 * @param framing - How the request marks the end of its body.
 * @returns The state, which is `Done` for an empty body.
 */
export const startBody: (framing: BodyFraming) => BodyState = (framing) => {
  if (framing._tag === "Chunked") {
    return chunkStart;
  }

  return framing.length === 0
    ? { _tag: "Done" }
    : { _tag: "Data", chunked: false, remaining: framing.length };
};

/**
 * Reads the next bytes a client sent and finds how many of them belong to
 * the request body. The bytes after the body come after the request, and
 * never reach the destination.
 *
 * @param state - Where the body stands before these bytes.
 * @param bytes - The bytes the client sent next.
 * @returns The new state and how many leading bytes are body, or a 400
 *   refusal for a malformed chunked body.
 */
export const advanceBody: (
  state: BodyState,
  bytes: Uint8Array
) => Result.Result<BodyProgress, Refusal> = (state, bytes) => {
  let current = state;
  let index = 0;

  while (current._tag !== "Done" && index < bytes.length) {
    if (current._tag === "Data") {
      const { next, taken } = takeData(
        current.chunked,
        current.remaining,
        bytes.length - index
      );

      current = next;

      index += taken;
    } else {
      const next = step(current, bytes[index] ?? 0);

      if (next === undefined) {
        return Result.fail(malformed);
      }

      current = next;

      index += 1;
    }
  }

  return Result.succeed({ length: index, state: current });
};
