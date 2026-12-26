import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Option from "effect/Option";
import type { PlatformError } from "effect/PlatformError";
import type * as ChildProcess from "effect/process/ChildProcess";
import type { ChildProcessHandle } from "effect/process/ChildProcessSpawner";
import type * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type { SocketServerError } from "effect/socket/SocketServer";
import type * as Stream from "effect/Stream";

import type { Listener } from "../net/listener.ts";
import type { RecordNotWritten, SandboxRecord } from "./record.ts";
import type { FileProfileInput, ProfileInput, RulesRefused } from "./rules.ts";
import type { NativeSandboxUnavailableError } from "./UnavailableError.ts";

export interface Launch {
  readonly argv: readonly [program: string, ...args: string[]];
  readonly options: ChildProcess.CommandOptions & Pick<Surroundings, "env">;
}

export interface WatchHooks {
  readonly onEnd: Effect.Effect<void>;
  readonly onReady: () => void;
}

export interface Surroundings {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

export type LaunchOf<Command> = (
  command: Command,
  surroundings: Surroundings
) => Effect.Effect<Launch, PlatformError | RulesRefused, Scope.Scope>;

export const startRetries = 10;

export class Platform extends Context.Service<
  Platform,
  {
    readonly birthTimeMovesBack: boolean;
    readonly canStartAgain: (error: PlatformError | RulesRefused) => boolean;
    readonly check: Effect.Effect<
      void,
      NativeSandboxUnavailableError | PlatformError | RulesRefused
    >;
    readonly command: (rules: ProfileInput) => LaunchOf<string>;
    readonly fileCommand: (
      rules: FileProfileInput
    ) => LaunchOf<readonly string[]>;
    readonly fileTools: {
      readonly copy: {
        readonly command: string;
        readonly modeOf: string;
        readonly tidy: string;
      };
      readonly mkdir: (path: string) => readonly string[];
      readonly read: (path: string) => readonly string[];
      readonly rename: (from: string, to: string) => readonly string[];
      readonly stat: readonly string[];
      readonly unlock: (keepsFlags: boolean) => string;
      readonly write: (path: string, parent: string) => readonly string[];
    };
    readonly groupOf: (handle: ChildProcessHandle) => Effect.Effect<
      Option.Option<{
        readonly ended: Effect.Effect<void>;
        readonly id: number;
      }>,
      PlatformError,
      Scope.Scope
    >;
    readonly ignoresCase: boolean;
    readonly listener: Effect.Effect<
      Listener,
      PlatformError | RulesRefused,
      Scope.Scope
    >;
    readonly name: string;
    readonly prepare: (
      rules: ProfileInput
    ) => Effect.Effect<
      void,
      NativeSandboxUnavailableError | PlatformError | RulesRefused
    >;
    readonly publish: (ports: readonly number[]) => Effect.Effect<
      {
        readonly hostPortOf: (
          port: number
        ) => Effect.Effect<number, SocketServerError>;
        readonly socket: Option.Option<string>;
      },
      PlatformError | RulesRefused | SocketServerError,
      Scope.Scope
    >;
    readonly record: {
      readonly isInFolder: boolean;
      readonly read: (
        root: string
      ) => Effect.Effect<Option.Option<SandboxRecord>, PlatformError>;
      readonly remove: (root: string) => Effect.Effect<void, PlatformError>;
      readonly write: (
        record: SandboxRecord
      ) => Effect.Effect<
        void,
        PlatformError | RecordNotWritten | Schema.SchemaError
      >;
    };
    readonly stateFolders: Effect.Effect<readonly string[], PlatformError>;
    readonly refusesLinks: boolean;
    readonly variables: (
      rules: ProfileInput
    ) => Readonly<Record<string, string>>;
    readonly watch: (
      root: string,
      hooks: WatchHooks
    ) => Stream.Stream<FileSystem.WatchEvent, PlatformError | RulesRefused>;
  }
>()("@ueberbrot/tanstack-ai-sandbox-native/platform/Platform") {}
