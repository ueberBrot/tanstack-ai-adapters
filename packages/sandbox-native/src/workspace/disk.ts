import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

export const linkLimit = 32;

const lstatIfThere = Effect.fnUntraced(function* lstat(path: string) {
  const fs = yield* FileSystem.FileSystem;

  return yield* fs.lstat(path).pipe(
    Effect.asSome,
    Effect.catchReason("PlatformError", "NotFound", () =>
      Effect.succeed(Option.none<FileSystem.File.Info>())
    )
  );
});

const isSameEntry = (one: FileSystem.File.Info, other: FileSystem.File.Info) =>
  one.dev === other.dev &&
  Option.isSome(one.ino) &&
  Option.contains(other.ino, one.ino.value);

const dataVolume = /^\/System\/Volumes\/Data(?=\/)/iu;

export const withoutDataVolume = Effect.fnUntraced(function* shortPath(
  path: string
) {
  const short = path.replace(dataVolume, "");

  if (short === path) {
    return path;
  }

  const found = yield* Effect.all([lstatIfThere(path), lstatIfThere(short)]);

  return Option.exists(Option.all(found), ([one, other]) =>
    isSameEntry(one, other)
  )
    ? short
    : path;
});

export const typeIfThere = (path: string) =>
  lstatIfThere(path).pipe(Effect.map(Option.map(({ type }) => type)));
