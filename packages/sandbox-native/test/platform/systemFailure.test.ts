import { describe, it } from "@effect/vitest";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import { systemFailure } from "../../src/platform/systemFailure.ts";

const Reason = Schema.Literals([
  "AlreadyExists",
  "BadResource",
  "Busy",
  "DirectoryNotEmpty",
  "InvalidData",
  "NotFound",
  "PermissionDenied",
  "TimedOut",
  "UnexpectedEof",
  "Unknown",
  "WouldBlock",
  "WriteZero",
]);

const Details = Schema.Struct({
  description: Schema.optional(Schema.String),
  method: Schema.String,
  module: Schema.String,
  pathOrDescriptor: Schema.optional(Schema.Union([Schema.String, Schema.Int])),
  syscall: Schema.optional(Schema.String),
});

const fields = ({ message, reason }: PlatformError.PlatformError) =>
  JSON.stringify([
    message,
    reason instanceof PlatformError.SystemError,
    Object.entries(reason),
  ]);

describe("a system failure", () => {
  it.prop(
    "is the PlatformError that Effect's systemError builds for the same reason and details",
    [Reason, Details],
    ([reason, details]) =>
      fields(systemFailure(reason, details)) ===
      fields(PlatformError.systemError({ _tag: reason, ...details }))
  );
});
