import { describe, expectTypeOf, it } from "@effect/vitest";

import type { Launch } from "../../src/platform/platform.ts";

type Env = Launch["options"]["env"];

describe("the options a launch starts a process with", () => {
  it("require an env that is never undefined", () => {
    expectTypeOf<
      object extends Pick<Launch["options"], "env"> ? "optional" : "required"
    >().toEqualTypeOf<"required">();

    expectTypeOf<
      undefined extends Env ? "undefined" : "defined"
    >().toEqualTypeOf<"defined">();
  });
});
