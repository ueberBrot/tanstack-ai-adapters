import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

export const canonicalPath = Effect.fnUntraced(function* canonical(
  path: string
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const missing: string[] = [];
  let existing = path;

  for (;;) {
    const resolved = yield* fs.realPath(existing).pipe(
      Effect.map(Option.some),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone)
    );

    if (Option.isSome(resolved)) {
      return paths.join(resolved.value, ...missing.toReversed());
    }

    const parent = paths.dirname(existing);

    if (parent === existing) {
      return path;
    }

    missing.push(paths.basename(existing));

    existing = parent;
  }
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
    Effect.map(Option.some),
    Effect.catchReason("PlatformError", "NotFound", () =>
      Effect.succeed(Option.none<FileSystem.File.Info>())
    )
  );
});

export const typeIfThere = (path: string) =>
  lstatIfThere(path).pipe(Effect.map(Option.map(({ type }) => type)));
