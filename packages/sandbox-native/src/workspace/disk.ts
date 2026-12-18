import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";

export const linkLimit = 32;

export const canonicalPath: (
  path: string
) => Effect.Effect<string, PlatformError, FileSystem.FileSystem | Path.Path> =
  Effect.fnUntraced(function* canonical(path) {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const parent = paths.dirname(path);

    const fromParent =
      parent === path
        ? Effect.succeed(path)
        : Effect.map(canonicalPath(parent), (real) =>
            paths.join(real, paths.basename(path))
          );

    return yield* fs
      .realPath(path)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => fromParent));
  });

export const withCanonicalParent = Effect.fnUntraced(function* canonicalParent(
  path: string
) {
  const paths = yield* Path.Path;

  return paths.join(
    yield* canonicalPath(paths.dirname(path)),
    paths.basename(path)
  );
});

export const lstatIfThere = Effect.fnUntraced(function* lstat(path: string) {
  const fs = yield* FileSystem.FileSystem;

  return yield* fs.lstat(path).pipe(
    Effect.asSome,
    Effect.catchReason("PlatformError", "NotFound", () =>
      Effect.succeed(Option.none<FileSystem.File.Info>())
    )
  );
});

export const typeIfThere = (path: string) =>
  lstatIfThere(path).pipe(Effect.map(Option.map(({ type }) => type)));
