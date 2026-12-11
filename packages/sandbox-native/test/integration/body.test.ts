import { describe, expect, it } from "@effect/vitest";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { advanceBody, startBody } from "../../src/body.ts";
import type { BodyFraming, BodyProgress } from "../../src/body.ts";

const ChunkData = Schema.String.check(Schema.isPattern(/^[a-z0\r\n]{1,40}$/u));

const Extension = Schema.String.check(
  Schema.isPattern(/^(?:;[a-z]{1,8}(?:=[a-z0-9]{1,8})?)?$/u)
);

const Chunks = Schema.Array(
  Schema.Tuple([ChunkData, Extension, Schema.Boolean])
).check(Schema.isMaxLength(5));

const Trailers = Schema.Array(
  Schema.String.check(
    Schema.isPattern(/^[A-Za-z][A-Za-z0-9-]{0,15}: [!-~]{1,20}$/u)
  )
).check(Schema.isMaxLength(3));

const Extra = Schema.String.check(Schema.isPattern(/^[ -~\r\n]{0,40}$/u));

const Cuts = Schema.Array(
  Schema.Int.check(Schema.isBetween({ maximum: 400, minimum: 0 }))
).check(Schema.isMaxLength(6));

const encoder = new TextEncoder();

const split = (bytes: Uint8Array, cuts: readonly number[]) => {
  const points = [
    0,
    ...cuts.map((cut) => cut % (bytes.length + 1)).toSorted((a, b) => a - b),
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

  return { done: state._tag === "Done", length };
};

const refuses = (body: string) => {
  const advanced = advanceBody(
    startBody({ _tag: "Chunked" }),
    encoder.encode(body)
  );

  return Result.isFailure(advanced) && advanced.failure.status === 400;
};

describe("request bodies", () => {
  it.prop(
    "ends a chunked body after its trailers, however the bytes arrive",
    [Chunks, Trailers, Extra, Cuts],
    ([chunks, trailers, extra, cuts]) => {
      const body = [
        ...chunks.map(([data, extension, upper]) => {
          const size = encoder.encode(data).length.toString(16);

          return `${upper ? size.toUpperCase() : size}${extension}\r\n${data}\r\n`;
        }),
        "0\r\n",
        ...trailers.map((trailer) => `${trailer}\r\n`),
        "\r\n",
      ].join("");

      const bytes = encoder.encode(body);

      return (
        JSON.stringify(
          bodyLength(
            { _tag: "Chunked" },
            split(encoder.encode(body + extra), cuts)
          )
        ) === JSON.stringify({ done: true, length: bytes.length })
      );
    }
  );

  it.prop(
    "ends a body after its Content-Length, however the bytes arrive",
    [ChunkData, Extra, Cuts],
    ([data, extra, cuts]) => {
      const { length } = encoder.encode(data);

      return (
        JSON.stringify(
          bodyLength(
            { _tag: "Length", length },
            split(encoder.encode(data + extra), cuts)
          )
        ) === JSON.stringify({ done: true, length })
      );
    }
  );

  it("has no body without Content-Length or Transfer-Encoding", () => {
    expect(
      bodyLength({ _tag: "Length", length: 0 }, [encoder.encode("GET / ")])
    ).toStrictEqual({ done: true, length: 0 });
  });

  it.each([
    { body: "5\nhello\r\n0\r\n\r\n", name: "a bare line feed after the size" },
    { body: "5\r\nhelloX\r\n0\r\n\r\n", name: "data longer than its size" },
    { body: "g\r\nhello\r\n", name: "a size that is not hexadecimal" },
    { body: "\r\nhello\r\n", name: "an empty size" },
    { body: "5 x\r\nhello\r\n", name: "text after the size" },
    { body: "0\r\n\n", name: "a bare line feed at the end" },
    { body: "0\r\nX-T: 1\n\r\n", name: "a bare line feed after a trailer" },
    {
      body: "10000000000000\r\n",
      name: "a size above 2^52",
    },
  ])("refuses a chunked body with $name", ({ body }) => {
    expect(refuses(body)).toBeTruthy();
  });
});
