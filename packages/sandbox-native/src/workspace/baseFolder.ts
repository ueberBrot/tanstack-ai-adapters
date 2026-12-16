import * as Config from "effect/Config";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as UserDirectories from "effect/persistence/UserDirectories";
import * as Ref from "effect/Ref";

import { expandHome } from "../platform/options.ts";
import type { SandboxConfig } from "../platform/options.ts";
import { Platform } from "../platform/platform.ts";

export class BaseFolderMoved extends Data.TaggedError("BaseFolderMoved")<{
  readonly base: string;
  readonly provider: string;
}> {
  override get message() {
    return `${this.provider}: baseDir ${JSON.stringify(this.base)} is a link in a folder that commands could write, or no longer leads to the folder it led to first`;
  }
}

const systemTemp = Config.String("TMPDIR").pipe(
  Config.orElse(() => Config.String("TMP")),
  Config.orElse(() => Config.String("TEMP")),
  Config.withDefault("/tmp"),
  Config.map((folder) =>
    folder.length > 1 && folder.endsWith("/") ? folder.slice(0, -1) : folder
  )
);

const baseFolder = (config: SandboxConfig) =>
  Option.match(config.baseDir, {
    onNone: () => systemTemp,
    onSome: Effect.succeed,
  });

export const pinnedBaseFolder = (config: SandboxConfig) => {
  const first = Ref.makeUnsafe(Option.none<string>());

  return Effect.fnUntraced(function* pinnedBase() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* Platform;
    const directories = yield* UserDirectories.UserDirectories;
    const base = yield* baseFolder(expandHome(config, yield* directories.home));

    yield* fs.makeDirectory(base, { recursive: true });

    const info = yield* fs.lstat(base);
    const real = yield* fs.realPath(base);

    const movableLink =
      info.type === "SymbolicLink" &&
      (yield* Effect.isSuccess(
        fs.access(path.dirname(base), { writable: true })
      ));

    if (movableLink) {
      return yield* new BaseFolderMoved({ provider: platform.name, base });
    }

    const pinned = yield* Ref.modify(first, (seen) => {
      const kept = Option.isSome(seen) ? seen.value : real;

      return [kept, Option.some(kept)];
    });

    if (pinned !== real) {
      return yield* new BaseFolderMoved({ provider: platform.name, base });
    }

    return real;
  });
};

export type BaseFolder = ReturnType<typeof pinnedBaseFolder>;
