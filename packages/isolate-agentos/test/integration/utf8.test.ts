import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { utf8ByteLength } from "../../src/utf8.ts";

const codeUnits = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ maximum, minimum }));

const Text = Schema.Array(
  Schema.Union([
    codeUnits(0x00, 0x1f),
    codeUnits(0x20, 0x7f),
    codeUnits(0x80, 0x7_ff),
    codeUnits(0xd8_00, 0xdf_ff),
    codeUnits(0x00, 0xff_ff),
  ])
);

describe(utf8ByteLength, () => {
  it.prop(
    "counts the bytes TextEncoder writes, lone surrogates included",
    [Text],
    ([units]) => {
      const text = String.fromCodePoint(...units);

      return utf8ByteLength(text) === new TextEncoder().encode(text).length;
    }
  );

  it.each([
    ["", 0],
    ["\u0000\n", 2],
    ["é", 2],
    ["€", 3],
    ["😀", 4],
    ["\uD83D", 3],
    ["\uDE00\uD83D", 6],
  ])("counts %j as %i bytes", (text, bytes) => {
    expect(utf8ByteLength(text)).toBe(bytes);
  });
});
