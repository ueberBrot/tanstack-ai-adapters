import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  advanceBody,
  Framings,
  startBody,
} from "../../../src/net/http/body.ts";
import type {
  BodyFraming,
  BodyProgress,
  BodyState,
} from "../../../src/net/http/body.ts";
import type { Refusal } from "../../../src/net/http/refusal.ts";
import { advanceReference, startReference } from "./body.test-utils.ts";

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

type Advance = (
  state: BodyState,
  bytes: Uint8Array
) => Result.Result<BodyProgress, Refusal>;

const trace = (
  start: BodyState,
  advance: Advance,
  pieces: readonly Uint8Array[]
) => {
  const steps: unknown[] = [];
  let state = start;

  for (const piece of pieces) {
    const advanced = advance(state, piece);

    if (Result.isFailure(advanced)) {
      const { reason, status } = advanced.failure;

      steps.push({ reason, status });

      return steps;
    }

    ({ state } = advanced.success);

    steps.push(advanced.success);

    if (Predicate.isTagged(state, "Done")) {
      return steps;
    }
  }

  return steps;
};

const traces = (framing: BodyFraming, pieces: readonly Uint8Array[]) => ({
  read: trace(startBody(framing), advanceBody, pieces),
  reference: trace(startReference(framing), advanceReference, pieces),
});

const sameAsReference = (
  framing: BodyFraming,
  pieces: readonly Uint8Array[]
) => {
  const { read, reference } = traces(framing, pieces);

  expect(read).toStrictEqual(reference);
};

const Token = Schema.Literals([
  "",
  "\t",
  "\n",
  "\r",
  "\r\n",
  " ",
  "0",
  "00000000000000000001",
  "1",
  "10000000000000",
  "1000000000000",
  ";",
  ";x=y",
  "A",
  "F",
  "X-T: v",
  "\u0000",
  "\u007F",
  "\u0080",
  "\u00FF",
  "a",
  "ffffffffffff",
  "fffffffffffff",
  "g",
]);

const Edits = Schema.Array(
  Schema.Tuple([
    Schema.Int.check(Schema.isBetween({ maximum: 4000, minimum: 0 })),
    Token,
    Schema.Boolean,
  ])
).check(Schema.isMaxLength(4));

const latin1 = (text: string) =>
  Uint8Array.from(text, (character) => character.codePointAt(0) ?? 0);

const edited = (
  body: string,
  edits: readonly (readonly [number, string, boolean])[]
) => {
  let text = body;

  for (const [at, token, replace] of edits) {
    const cut = at % (text.length + 1);

    text = text.slice(0, cut) + token + text.slice(replace ? cut + 1 : cut);
  }

  return text;
};

const chunkedBody = (
  chunks: readonly (readonly [number, string, boolean])[],
  trailers: readonly string[]
) =>
  [
    ...chunks.map(([length, extension, upper]) => {
      const size = length.toString(16);

      return `${upper ? size.toUpperCase() : size}${extension}\r\n${dataOf(length)}\r\n`;
    }),
    "0\r\n",
    ...trailers.map((trailer) => `${trailer}\r\n`),
    "\r\n",
  ].join("");

const samples = [
  "1\r\na\r\n0\r\n\r\n",
  "A ; x=y\r\n0123456789\r\n0;z\r\nX-T: v\r\nY: w\r\n\r\nextra",
  "5\nhello\r\n0\r\n\r\n",
  "5\r\nhelloXY0\r\n\r\n",
  "1\r\na\rX0\r\n\r\n",
  "1\r\na\r\r\n0\r\n\r\n",
  "1\rX\r\na\r\n",
  "5 x\r\nhello\r\n",
  "0\r\n\rX",
  "0\r\nX-T: 1\n\r\n",
  "fffffffffffff\r\n",
  "10000000000000\r\n",
];

const everyByte = Array.from({ length: 256 }, (_, byte) =>
  String.fromCodePoint(byte)
);

describe("request bodies", () => {
  it.prop(
    "ends a chunked body after its trailers, however the bytes arrive",
    [Chunks, Trailers, Extra, Cuts],
    ([chunks, trailers, extra, cuts]) => {
      const body = chunkedBody(chunks, trailers);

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

  it.prop(
    "reads a chunked body like the byte-at-a-time reference, however it is edited or split",
    [Chunks, Trailers, Extra, Edits, Cuts],
    ([chunks, trailers, extra, edits, cuts]) => {
      sameAsReference(
        Framings.Chunked(),
        split(
          latin1(edited(chunkedBody(chunks, trailers) + extra, edits)),
          cuts
        )
      );
    }
  );

  it.prop(
    "reads a sized body like the byte-at-a-time reference, however it is split",
    [ContentLength, Extra, Cuts],
    ([length, extra, cuts]) => {
      sameAsReference(
        Framings.Length({ length }),
        split(latin1(dataOf(length) + extra), cuts)
      );
    }
  );

  it.each(samples)(
    "reads %j like the reference, split at every position",
    (sample) => {
      const bytes = latin1(sample);

      const splits = [
        Array.from(bytes, (_, at) => bytes.subarray(at, at + 1)),
        ...Array.from({ length: bytes.length + 1 }, (_, at) =>
          split(bytes, [at])
        ),
      ].map((pieces) => traces(Framings.Chunked(), pieces));

      expect(splits.map(({ read }) => read)).toStrictEqual(
        splits.map(({ reference }) => reference)
      );
    }
  );
});
