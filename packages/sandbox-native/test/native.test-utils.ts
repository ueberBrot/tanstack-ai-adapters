import * as Effect from "effect/Effect";
import * as UserDirectories from "effect/persistence/UserDirectories";
import * as CommandLine from "effect/process/CommandLine";
import * as Result from "effect/Result";

import type { LaunchOf } from "../src/platform/platform.ts";
import type { ProfileInput } from "../src/platform/rules.ts";
import type { PlatformLayer } from "../src/sandbox/runtime.ts";
import type { seatbeltSandbox, withSeatbeltBridge } from "../src/Seatbelt.ts";
import type { decodeOptions } from "../src/seatbelt/options.ts";

export const quote = (word: string) =>
  Result.getOrThrow(CommandLine.quote(word));

export const state = Effect.runSync(
  UserDirectories.UserDirectories.pipe(
    Effect.flatMap((directories) =>
      directories.state("tanstack-ai-sandbox-native")
    ),
    Effect.provide(UserDirectories.layer)
  )
);

export interface NativePlatform {
  readonly bare: readonly [program: string, ...args: string[]];
  readonly bridge: typeof withSeatbeltBridge;
  readonly copyRecord: (fromWord: string, toWord: string) => string;
  readonly decodeOptions: typeof decodeOptions;
  readonly layer: PlatformLayer;
  readonly linkMode: number;
  readonly lock: (word: string) => string;
  readonly lockFully: (word: string) => string;
  readonly name: string;
  readonly protect: (word: string) => string;
  readonly readRecord: (word: string) => string;
  readonly refused: {
    readonly outside: RegExp;
    readonly read: RegExp;
    readonly write: RegExp;
  };
  readonly removeRecord: (word: string) => string;
  readonly sandbox: typeof seatbeltSandbox;
  readonly underRules: (
    writable: readonly string[],
    writeDenied: ProfileInput["writeDenied"]
  ) => LaunchOf<readonly string[]>;
  readonly stick: (word: string) => string;
  readonly unlock: (word: string) => string;
  readonly unprotect: (word: string) => string;
  readonly writeRecord: (word: string, record: string) => string;
}
