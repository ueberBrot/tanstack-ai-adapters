import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { advanceBody, Framings, startBody } from "../../src/net/body.ts";
import type { BodyFraming, BodyProgress } from "../../src/net/body.ts";

const ChunkSize = Schema.Int.check(
  Schema.isBetween({ maximum: 600, minimum: 1 })
);

const ContentLength = Schema.Int.check(
  Schema.isBetween({ maximum: 600, minimum: 0 })
);

const Extension = Schema.String.check(
  Schema.isPattern(/^(?:[ \t]{0,2};[a-z]{1,8}(?:=[a-z0-9]{1,8})?)?$/u)
);

const Chunks = Schema.Array(
  Schema.Tuple([ChunkSize, Extension, Schema.Boolean])
).check(Schema.isMaxLength(5));

const Trailers = Schema.Array(
  Schema.String.check(
    Schema.isPattern(/^[A-Za-z][A-Za-z0-9-]{0,15}: [!-~]{1,20}$/u)
  )
).check(Schema.isMaxLength(3));

const Extra = Schema.String.check(Schema.isPattern(/^[ -~\r\n]{0,40}$/u));

const Cuts = Schema.Array(
  Schema.Int.check(Schema.isBetween({ maximum: 4000, minimum: 0 }))
).check(Schema.isMaxLength(6));

const encoder = new TextEncoder();

const split = (bytes: Uint8Array, cuts: readonly number[]) => {
  const points = [
    0,
    ...Arr.sort(
      cuts.map((cut) => cut % (bytes.length + 1)),
      Order.Number
    ),
    bytes.length,
  ];

  return points
    .slice(1)
    .map((end, index) => bytes.subarray(points[index], end));
};

const bodyLength = (framing: BodyFraming, pieces: readonly Uint8Array[]) => {
  let state = startBody(framing);
  let length = 0;

  for (const piece of pieces) {
    const advanced: BodyProgress = Result.getOrThrow(advanceBody(state, piece));

    ({ state } = advanced);

    length += advanced.length;
  }

  return { done: Predicate.isTagged(state, "Done"), length };
};

const dataOf = (size: number) => "a\r\n0\r\n\r\n".repeat(size).slice(0, size);

const outcomeOf = (body: string) =>
  Result.match(
    advanceBody(
      startBody(Framings.Chunked()),
      Uint8Array.from(body, (character) => character.codePointAt(0) ?? 0)
    ),
    {
      onFailure: ({ status }) => status,
      onSuccess: ({ state }) => state._tag,
    }
  );

const everyByte = Array.from({ length: 256 }, (_, byte) =>
  String.fromCodePoint(byte)
);

describe("request bodies", () => {
  it.prop(
    "ends a chunked body after its trailers, however the bytes arrive",
    [Chunks, Trailers, Extra, Cuts],
    ([chunks, trailers, extra, cuts]) => {
      const body = [
        ...chunks.map(([length, extension, upper]) => {
          const size = length.toString(16);

          return `${upper ? size.toUpperCase() : size}${extension}\r\n${dataOf(length)}\r\n`;
        }),
        "0\r\n",
        ...trailers.map((trailer) => `${trailer}\r\n`),
        "\r\n",
      ].join("");

      const bytes = encoder.encode(body);

      return (
        JSON.stringify(
          bodyLength(
            Framings.Chunked(),
            split(encoder.encode(body + extra), cuts)
          )
        ) === JSON.stringify({ done: true, length: bytes.length })
      );
    }
  );

  it.prop(
    "ends a body after its Content-Length, however the bytes arrive",
    [ContentLength, Extra, Cuts],
    ([length, extra, cuts]) =>
      JSON.stringify(
        bodyLength(
          Framings.Length({ length }),
          split(encoder.encode(dataOf(length) + extra), cuts)
        )
      ) === JSON.stringify({ done: true, length })
  );

  it.each([
    { before: "", name: "a hexadecimal digit as a size", valid: /[\da-f]/iu },
    {
      before: "1",
      name: "a digit, whitespace, a semicolon or a line end after a size",
      valid: /[\da-f\t ;\r]/iu,
    },
    {
      before: "1;",
      name: "text or a line end in a chunk extension",
      valid: /[\t\r -~\u0080-ÿ]/u,
    },
    {
      before: "0\r\nX-T: ",
      name: "text or a line end in a trailer",
      valid: /[\t\r -~\u0080-ÿ]/u,
    },
  ])("takes only $name", ({ before, valid }) => {
    expect(
      everyByte.filter((byte) => outcomeOf(before + byte) !== "BadRequest")
    ).toStrictEqual(everyByte.filter((byte) => valid.test(byte)));
  });

  it.each([
    { body: "5\nhello\r\n0\r\n\r\n", name: "a bare line feed after the size" },
    { body: "5\r\nhelloXY0\r\n\r\n", name: "data longer than its size" },
    { body: "\r\nhello\r\n", name: "an empty size" },
    { body: "5 x\r\nhello\r\n", name: "text after the size" },
    { body: "0\r\n\n", name: "a bare line feed at the end" },
    { body: "0\r\n\rX", name: "a bare carriage return at the end" },
    { body: "0\r\nX-T: 1\n\r\n", name: "a bare line feed after a trailer" },
    { body: "10000000000000\r\n", name: "a size above 2^52" },
  ])("refuses a chunked body with $name", ({ body }) => {
    expect(outcomeOf(body)).toBe("BadRequest");
  });
});
