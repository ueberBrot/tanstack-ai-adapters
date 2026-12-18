import * as Data from "effect/Data";
import * as Match from "effect/Match";
import * as Result from "effect/Result";

import { Refusal } from "./refusal.ts";

export type BodyFraming =
  | { readonly _tag: "Chunked" }
  | { readonly _tag: "Length"; readonly length: number };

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

export interface BodyProgress {
  readonly length: number;
  readonly state: BodyState;
}

export const Framings = Data.taggedEnum<BodyFraming>();

const State = Data.taggedEnum<BodyState>();

const isChunked = Framings.$is("Chunked");

const isDone = State.$is("Done");

interface Cursor {
  readonly bytes: Uint8Array;
  index: number;
}

type Step = BodyState | undefined;

type SizeState = Extract<BodyState, { readonly _tag: "Size" }>;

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

const skipWhile = (
  bytes: Uint8Array,
  from: number,
  keep: (byte: number) => boolean
) => {
  let index = from;

  while (index < bytes.length && keep(bytes[index] ?? 0)) {
    index += 1;
  }

  return index;
};

const lineEnd: (next: BodyState) => BodyState = (next) =>
  State.Literal({ byte: lineFeed, next });

const done: BodyState = State.Done();

const lineStart: BodyState = State.LineStart();

const trailer: BodyState = State.Trailer();

const chunkStart: BodyState = State.Size({ digits: 0, size: 0 });

const chunkLineEnd: BodyState = lineEnd(chunkStart);

const afterChunk: BodyState = State.Literal({
  byte: carriageReturn,
  next: chunkLineEnd,
});

const trailerLineEnd: BodyState = lineEnd(lineStart);

const lastLineEnd: BodyState = lineEnd(done);

const afterSizeLine: (size: number) => BodyState = (size) =>
  lineEnd(
    size === 0 ? lineStart : State.Data({ chunked: true, remaining: size })
  );

const endExtension: (cursor: Cursor, size: number) => Step = (cursor, size) => {
  const { bytes } = cursor;
  const end = skipWhile(bytes, cursor.index, isFieldByte);

  if (end === bytes.length) {
    cursor.index = end;

    return State.Extension({ size });
  }

  cursor.index = end + 1;

  return bytes[end] === carriageReturn ? afterSizeLine(size) : undefined;
};

const endWhitespace: (cursor: Cursor, size: number) => Step = (
  cursor,
  size
) => {
  const { bytes } = cursor;
  const end = skipWhile(bytes, cursor.index, isWhitespace);

  if (end === bytes.length) {
    cursor.index = end;

    return State.Whitespace({ size });
  }

  cursor.index = end + 1;

  return bytes[end] === semicolon ? endExtension(cursor, size) : undefined;
};

const endTrailer: (cursor: Cursor) => Step = (cursor) => {
  const { bytes } = cursor;
  const end = skipWhile(bytes, cursor.index, isFieldByte);

  if (end === bytes.length) {
    cursor.index = end;

    return trailer;
  }

  cursor.index = end + 1;

  return bytes[end] === carriageReturn ? trailerLineEnd : undefined;
};

const startLine: (cursor: Cursor) => Step = (cursor) => {
  if (cursor.bytes[cursor.index] === carriageReturn) {
    cursor.index += 1;

    return lastLineEnd;
  }

  return endTrailer(cursor);
};

const takeData = (cursor: Cursor, chunked: boolean, remaining: number) => {
  const available = cursor.bytes.length - cursor.index;

  if (available < remaining) {
    cursor.index = cursor.bytes.length;

    return State.Data({ chunked, remaining: remaining - available });
  }

  cursor.index += remaining;

  return chunked ? afterChunk : done;
};

const takeLiteral: (cursor: Cursor, byte: number, next: BodyState) => Step = (
  cursor,
  byte,
  next
) => {
  const matches = cursor.bytes[cursor.index] === byte;

  cursor.index += 1;

  return matches ? next : undefined;
};

const readSize = (cursor: Cursor, from: number) => {
  const { bytes } = cursor;
  let size = from;
  let digit = hexValue(bytes[cursor.index] ?? 0);

  while (
    cursor.index < bytes.length &&
    digit !== undefined &&
    size < largestSize
  ) {
    size = size * 16 + digit;

    cursor.index += 1;

    digit = hexValue(bytes[cursor.index] ?? 0);
  }

  return size;
};

const endSizeLine: (cursor: Cursor, digits: number, size: number) => Step = (
  cursor,
  digits,
  size
) => {
  const byte = cursor.bytes[cursor.index] ?? 0;

  if (digits > 0 && byte === carriageReturn) {
    return takeLiteral(cursor, carriageReturn, afterSizeLine(size));
  }

  return digits > 0 && hexValue(byte) === undefined
    ? endWhitespace(cursor, size)
    : undefined;
};

const isLineEnd = (bytes: Uint8Array, at: number) =>
  bytes[at] === carriageReturn && bytes[at + 1] === lineFeed;

const readChunks: (cursor: Cursor, from: SizeState) => Step = (
  cursor,
  from
) => {
  const { bytes } = cursor;
  let { digits, size } = from;

  for (;;) {
    const start = cursor.index;

    size = readSize(cursor, size);

    digits += cursor.index - start;

    if (cursor.index === bytes.length) {
      return State.Size({ digits, size });
    }

    if (digits === 0 || !isLineEnd(bytes, cursor.index)) {
      return endSizeLine(cursor, digits, size);
    }

    cursor.index += 2;

    if (size === 0) {
      return lineStart;
    }

    const next = takeData(cursor, true, size);

    if (!isLineEnd(bytes, cursor.index)) {
      return next;
    }

    cursor.index += 2;

    digits = 0;

    size = 0;
  }
};

const resume = Match.fn((_cursor: Cursor, state: BodyState) => state).pipe(
  Match.withReturnType<Step>(),
  Match.tag("Data", ({ chunked, remaining }, cursor) =>
    takeData(cursor, chunked, remaining)
  ),
  Match.tag("Done", (state) => state),
  Match.tag("Extension", ({ size }, cursor) => endExtension(cursor, size)),
  Match.tag("LineStart", (_state, cursor) => startLine(cursor)),
  Match.tag("Literal", ({ byte, next }, cursor) =>
    takeLiteral(cursor, byte, next)
  ),
  Match.tag("Size", (state, cursor) => readChunks(cursor, state)),
  Match.tag("Trailer", (_state, cursor) => endTrailer(cursor)),
  Match.tag("Whitespace", ({ size }, cursor) => endWhitespace(cursor, size)),
  Match.exhaustive
);

const malformed = new Refusal({
  reason: "The chunked request body is malformed",
  status: "BadRequest",
});

export const startBody: (framing: BodyFraming) => BodyState = (framing) => {
  if (isChunked(framing)) {
    return chunkStart;
  }

  return framing.length === 0
    ? done
    : State.Data({ chunked: false, remaining: framing.length });
};

export const advanceBody: (
  state: BodyState,
  bytes: Uint8Array
) => Result.Result<BodyProgress, Refusal> = (state, bytes) => {
  const cursor: Cursor = { bytes, index: 0 };
  let current: Step = state;

  while (
    current !== undefined &&
    !isDone(current) &&
    cursor.index < bytes.length
  ) {
    current = resume(cursor, current);
  }

  return current === undefined
    ? Result.fail(malformed)
    : Result.succeed({ length: cursor.index, state: current });
};
