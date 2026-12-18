import { describe, it } from "@effect/vitest";
import * as PlatformError from "effect/PlatformError";
import * as Predicate from "effect/Predicate";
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
  cause: Schema.optional(Schema.Unknown),
  description: Schema.optional(Schema.String),
  method: Schema.String,
  module: Schema.String,
  pathOrDescriptor: Schema.optional(Schema.Union([Schema.String, Schema.Int])),
  syscall: Schema.optional(Schema.String),
});

type GivenDetails = typeof Details.Type;

const keeps = (system: PlatformError.SystemError, details: GivenDetails) =>
  [
    [system.module, details.module],
    [system.method, details.method],
    [system.pathOrDescriptor, details.pathOrDescriptor],
    [system.description, details.description],
    [system.syscall, details.syscall],
    [system.cause, details.cause],
  ].every(([kept, given]) => Object.is(kept, given));

const partsOf = (reason: string, details: GivenDetails) => [
  `${reason}: ${details.module}.${details.method}`,
  details.pathOrDescriptor === undefined
    ? ""
    : ` (${details.pathOrDescriptor})`,
  (details.description ?? "") === "" ? "" : `: ${details.description}`,
];

describe("a system failure", () => {
  it.prop(
    "keeps its reason and details, and names them in its message",
    [Reason, Details],
    ([reason, details]) => {
      const { message, reason: system } = systemFailure(reason, details);

      return (
        system instanceof PlatformError.SystemError &&
        Predicate.isTagged(system, reason) &&
        keeps(system, details) &&
        partsOf(reason, details).every((part) => message.includes(part))
      );
    }
  );
});
