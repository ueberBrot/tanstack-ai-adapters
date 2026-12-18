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

const lineEnd: (next: BodyState) => BodyState = (next) =>
  State.Literal({ byte: lineFeed, next });

const chunkStart: BodyState = State.Size({ digits: 0, size: 0 });

const afterChunk: BodyState = State.Literal({
  byte: carriageReturn,
  next: lineEnd(chunkStart),
});

const afterSizeLine: (size: number) => BodyState = (size) =>
  lineEnd(
    size === 0
      ? State.LineStart()
      : State.Data({ chunked: true, remaining: size })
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
    return State.Extension({ size });
  }

  if (isWhitespace(byte)) {
    return State.Whitespace({ size });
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
    : State.Size({ digits: digits + 1, size: size * 16 + digit });
};

const afterWhitespace: (size: number, byte: number) => Step = (size, byte) => {
  if (byte === semicolon) {
    return State.Extension({ size });
  }

  return isWhitespace(byte) ? State.Whitespace({ size }) : undefined;
};

const step: (byte: number, state: LineState) => Step = Match.fn(
  (_byte: number, state: LineState) => state
).pipe(
  Match.withReturnType<Step>(),
  Match.tag("Size", (state, byte) => readSize(state.digits, state.size, byte)),
  Match.tag("Whitespace", (state, byte) => afterWhitespace(state.size, byte)),
  Match.tag("Extension", (state, byte) =>
    lineByte(byte, state, afterSizeLine(state.size))
  ),
  Match.tag("LineStart", (_state, byte) =>
    lineByte(byte, State.Trailer(), lineEnd(State.Done()))
  ),
  Match.tag("Trailer", (state, byte) =>
    lineByte(byte, state, lineEnd(State.LineStart()))
  ),
  Match.tag("Literal", (state, byte) =>
    byte === state.byte ? state.next : undefined
  ),
  Match.exhaustive
);

const takeData = (chunked: boolean, remaining: number, available: number) => {
  const taken = Math.min(remaining, available);
  const left = remaining - taken;
  const done: BodyState = State.Done();

  if (left > 0) {
    return { taken, next: State.Data({ chunked, remaining: left }) };
  }

  return { next: chunked ? afterChunk : done, taken };
};

const malformed = new Refusal({
  reason: "The chunked request body is malformed",
  status: "BadRequest",
});

export const startBody: (framing: BodyFraming) => BodyState = (framing) => {
  if (Framings.$is("Chunked")(framing)) {
    return chunkStart;
  }

  return framing.length === 0
    ? State.Done()
    : State.Data({ chunked: false, remaining: framing.length });
};

export const advanceBody: (
  state: BodyState,
  bytes: Uint8Array
) => Result.Result<BodyProgress, Refusal> = (state, bytes) => {
  let current = state;
  let index = 0;

  while (!State.$is("Done")(current) && index < bytes.length) {
    if (State.$is("Data")(current)) {
      const { next, taken } = takeData(
        current.chunked,
        current.remaining,
        bytes.length - index
      );

      current = next;

      index += taken;
    } else {
      const next = step(bytes[index] ?? 0, current);

      if (next === undefined) {
        return Result.fail(malformed);
      }

      current = next;

      index += 1;
    }
  }

  return Result.succeed({ length: index, state: current });
};
