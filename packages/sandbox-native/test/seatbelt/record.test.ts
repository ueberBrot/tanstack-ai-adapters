import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { RecordNotWritten } from "../../src/platform/record.ts";
import { isLinux } from "../platform.test-utils.ts";
import { writeRecordOf } from "../sandbox.test-utils.ts";

describe.skipIf(isLinux)("the record of a sandbox on macOS", () => {
  it.live(
    "reports when macOS cannot write it",
    Effect.fnUntraced(function* failsWhenMacosCannot() {
      const failure = yield* Effect.flip(writeRecordOf("/missing"));

      expect(failure).toBeInstanceOf(RecordNotWritten);
    })
  );
});
