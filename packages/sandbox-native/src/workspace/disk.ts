import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

export const linkLimit = 32;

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
