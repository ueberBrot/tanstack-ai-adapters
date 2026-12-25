import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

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

export const typeIfThere = (path: string) =>
  lstatIfThere(path).pipe(Effect.map(Option.map(({ type }) => type)));

export const typeIfSeen = (path: string) =>
  typeIfThere(path).pipe(
    Effect.catchReason(
      "PlatformError",
      "PermissionDenied",
      () => Effect.succeedNone
    )
  );

export type TypeAt = (
  at: string
) => Effect.Effect<
  Option.Option<FileSystem.File.Type>,
  PlatformError.PlatformError,
  FileSystem.FileSystem
>;

export const isRealFolder = Effect.fnUntraced(function* isFolderWithoutLinks(
  typeOf: TypeAt,
  folder: string
) {
  const names = folder.split("/").filter((name) => name !== "");

  for (const depth of names.keys()) {
    const at = `/${names.slice(0, depth + 1).join("/")}`;

    if (!Option.contains(yield* typeOf(at), "Directory")) {
      return false;
    }
  }

  return true;
});

const isSameEntry = (one: FileSystem.File.Info, other: FileSystem.File.Info) =>
  one.dev === other.dev &&
  Option.isSome(one.ino) &&
  Option.contains(other.ino, one.ino.value);

const dataVolume = /^\/System\/Volumes\/Data(?=\/)/iu;

export const withoutDataVolume = Effect.fnUntraced(function* shortPath(
  path: string
) {
  const paths = yield* Path.Path;
  const short = path.replace(dataVolume, "");

  if (
    short === path ||
    !(yield* isRealFolder(typeIfThere, paths.dirname(short)))
  ) {
    return path;
  }

  const found = yield* Effect.all([lstatIfThere(path), lstatIfThere(short)]);

  return Option.exists(Option.all(found), ([one, other]) =>
    isSameEntry(one, other)
  )
    ? short
    : path;
});
