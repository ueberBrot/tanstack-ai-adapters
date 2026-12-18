import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  decodeWith,
  DenyWriteEntry,
  optionFields,
} from "../platform/options.ts";
import type { SeatbeltSandboxOptions } from "./SeatbeltOptions.ts";

const Options = Schema.Struct({
  ...optionFields(DenyWriteEntry),
  keychain: Schema.Boolean.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(false))
  ),
  trustd: Schema.optionalKey(Schema.Boolean),
});

export const decodeOptions = (input: SeatbeltSandboxOptions) =>
  decodeWith(Options, "seatbeltSandbox()", input);
