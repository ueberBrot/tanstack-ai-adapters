import * as Config from "effect/Config";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";

import { expandPaths } from "../platform/options.ts";
import type { SandboxConfig } from "../platform/options.ts";
import { Platform } from "../platform/platform.ts";
import { canonicalPath, pathOnDisk, withCanonicalParent } from "./links.ts";

export class BaseFolderMoved extends Data.TaggedError("BaseFolderMoved")<{
  readonly base: string;
  readonly provider: string;
}> {
  override get message() {
    return `${this.provider}: baseDir ${JSON.stringify(this.base)} is a link in a folder that commands could write, or no longer leads to the folder it led to first`;
  }
}

const systemTemp = Config.NonEmptyString("TMPDIR").pipe(
  Config.orElse(() => Config.NonEmptyString("TMP")),
  Config.orElse(() => Config.NonEmptyString("TEMP")),
  Config.orElse(() => Config.succeed("/tmp"))
);

export const writtenBaseFolder = Effect.fnUntraced(function* writtenBase({
  baseDir,
}: SandboxConfig) {
  const path = yield* Path.Path;

  return Option.isSome(baseDir)
    ? baseDir.value
    : path.resolve(yield* systemTemp);
});

export const pinnedBaseFolder = (config: SandboxConfig) => {
  const first = Ref.makeUnsafe(Option.none<string>());

  return Effect.fnUntraced(function* pinnedBase() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* Platform;
    const base = yield* writtenBaseFolder(yield* expandPaths(config));

    yield* fs.makeDirectory(yield* canonicalPath(base), { recursive: true });

    const info = yield* fs.lstat(yield* withCanonicalParent(base));
    const real = yield* pathOnDisk(base);

    const movableLink =
      info.type === "SymbolicLink" &&
      (yield* Effect.isSuccess(
        Effect.flatMap(pathOnDisk(path.dirname(base)), (parent) =>
          fs.access(parent, { writable: true })
        )
      ));

    if (movableLink) {
      return yield* new BaseFolderMoved({ provider: platform.name, base });
    }

    const pinned = yield* Ref.updateAndGet(first, (seen) =>
      Option.orElseSome(seen, () => real)
    );

    if (!Option.contains(pinned, real)) {
      return yield* new BaseFolderMoved({ provider: platform.name, base });
    }

    return real;
  });
};

export type BaseFolder = ReturnType<typeof pinnedBaseFolder>;
