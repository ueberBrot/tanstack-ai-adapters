import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type { PlatformError } from "effect/PlatformError";
import type * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import type { RecordNotWritten, SandboxRecord } from "./record.ts";
import type { FileProfileInput, ProfileInput } from "./rules.ts";
import type { NativeSandboxUnavailableError } from "./UnavailableError.ts";

export type Argv = readonly [program: string, ...args: string[]];

export type ArgvOf<Command> = (
  command: Command,
  cwd: string
) => Effect.Effect<Argv, PlatformError, Scope.Scope>;

export class Platform extends Context.Service<
  Platform,
  {
    readonly check: Effect.Effect<void, NativeSandboxUnavailableError>;
    readonly command: (rules: ProfileInput) => ArgvOf<string>;
    readonly fileCommand: (
      rules: FileProfileInput
    ) => ArgvOf<readonly string[]>;
    readonly name: string;
    readonly record: {
      readonly read: (
        root: string
      ) => Effect.Effect<Option.Option<SandboxRecord>, PlatformError>;
      readonly write: (
        record: SandboxRecord
      ) => Effect.Effect<
        void,
        PlatformError | RecordNotWritten | Schema.SchemaError
      >;
    };
  }
>()("@ueberbrot/tanstack-ai-sandbox-native/sandbox/Platform") {}
