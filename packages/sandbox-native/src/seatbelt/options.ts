import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  decodeWith,
  DenyWriteEntry,
  optionFields,
} from "../platform/options.ts";
import { Port } from "../platform/port.ts";
import type { SeatbeltSandboxOptions } from "./SeatbeltOptions.ts";

const Options = Schema.Struct({
  ...optionFields(DenyWriteEntry, Port),
  keychain: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false))
  ),
  trustd: Schema.optional(Schema.Boolean),
});

export const decodeOptions = (input: SeatbeltSandboxOptions) =>
  decodeWith(Options, "seatbeltSandbox()", input);
