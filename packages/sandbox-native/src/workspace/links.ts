import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import type { ProfileInput } from "../platform/rules.ts";
import { linkLimit, lstatIfThere } from "./disk.ts";

export interface Lookup {
  readonly end: string;
  readonly endLinks: readonly string[];
  readonly folders: readonly string[];
  readonly reachedAll: boolean;
  readonly waypoints: ProfileInput["waypoints"];
  readonly written: string;
}

export class TooManyLinks extends Data.TaggedError("TooManyLinks")<{
  readonly written: string;
}> {}

const namesOf = (path: string) =>
  path.split("/").filter((name) => name !== "" && name !== ".");

const lookupFrom: (
  passed: Lookup,
  names: readonly string[],
  links: number
) => Effect.Effect<
  Lookup,
  PlatformError.PlatformError | TooManyLinks,
  FileSystem.FileSystem | Path.Path
> = Effect.fnUntraced(function* lookup(passed, names, links) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const { end, endLinks, reachedAll, waypoints, written } = passed;
  const [name, ...rest] = names;

  if (name === undefined) {
    return passed;
  }

  if (name === "..") {
    return yield* lookupFrom(
      {
        ...passed,
        end: paths.dirname(end),
        waypoints: [...waypoints, { at: end, written }],
      },
      rest,
      links
    );
  }

  const next = paths.join(end, name);
  const folders = [...passed.folders, end];
  const info = yield* lstatIfThere(next);

  if (Option.isNone(info) || info.value.type !== "SymbolicLink") {
    return yield* lookupFrom(
      {
        ...passed,
        end: next,
        folders,
        reachedAll: reachedAll && Option.isSome(info),
      },
      rest,
      links
    );
  }

  if (links >= linkLimit) {
    return yield* new TooManyLinks({ written });
  }

  const target = yield* fs.readLink(next);

  return yield* lookupFrom(
    {
      end: target.startsWith("/") ? "/" : end,
      endLinks: rest.length === 0 ? [...endLinks, next] : endLinks,
      waypoints: [...waypoints, { at: next, written }],
      folders,
      reachedAll,
      written,
    },
    [...namesOf(target), ...rest],
    links + 1
  );
});

export const followLinks = (written: string) =>
  lookupFrom(
    {
      end: "/",
      endLinks: [],
      folders: [],
      reachedAll: true,
      waypoints: [],
      written,
    },
    namesOf(written),
    0
  );

const failedRealPath = (
  reason: "BadResource" | "NotFound",
  path: string,
  description?: string
) =>
  PlatformError.systemError({
    _tag: reason,
    module: "FileSystem",
    method: "realPath",
    pathOrDescriptor: path,
    description,
  });

export const pathOnDisk: (
  path: string
) => Effect.Effect<
  string,
  PlatformError.PlatformError,
  FileSystem.FileSystem | Path.Path
> = Effect.fnUntraced(function* onDisk(path) {
  const paths = yield* Path.Path;

  const { end, reachedAll } = yield* followLinks(paths.resolve(path)).pipe(
    Effect.catchTag("TooManyLinks", () =>
      Effect.fail(
        failedRealPath(
          "BadResource",
          path,
          `leads through more than ${linkLimit} symbolic links`
        )
      )
    )
  );

  return reachedAll ? end : yield* failedRealPath("NotFound", path);
});

export const canonicalPath: (
  path: string
) => Effect.Effect<
  string,
  PlatformError.PlatformError,
  FileSystem.FileSystem | Path.Path
> = Effect.fnUntraced(function* canonical(path) {
  const paths = yield* Path.Path;
  const parent = paths.dirname(path);

  const fromParent =
    parent === path
      ? Effect.succeed(path)
      : Effect.map(canonicalPath(parent), (real) =>
          paths.join(real, paths.basename(path))
        );

  return yield* pathOnDisk(path).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => fromParent)
  );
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
