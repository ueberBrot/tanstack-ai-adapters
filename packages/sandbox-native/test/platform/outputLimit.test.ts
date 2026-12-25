import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Stream from "effect/Stream";

import { limitOutput, OutputTooLarge } from "../../src/platform/outputLimit.ts";

const mebibyte = new Uint8Array(1024 * 1024);

const hundredMebibytes = Stream.range(1, 100).pipe(Stream.map(() => mebibyte));

describe("the limit of a collected output", () => {
  it.effect(
    "lets 100 MiB through and refuses one byte more",
    Effect.fnUntraced(function* limits() {
      const more = Stream.concat(
        hundredMebibytes,
        Stream.make(new Uint8Array(1))
      );

      expect(
        yield* Effect.exit(Stream.runDrain(limitOutput(hundredMebibytes)))
      ).toStrictEqual(Exit.void);

      const refused = yield* Effect.flip(Stream.runDrain(limitOutput(more)));

      expect(refused).toBeInstanceOf(OutputTooLarge);

      expect(refused.message).toBe(
        "the output is larger than the limit of 100 MiB"
      );
    })
  );
});
