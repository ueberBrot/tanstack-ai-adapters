import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import type { ProfileInput } from "../platform/rules.ts";
import { linkLimit, typeIfThere } from "./disk.ts";
import { isLastName, stepFrom } from "./linkStep.ts";
import type { Walker } from "./linkStep.ts";

export interface Lookup {
  readonly end: string;
  readonly endLinks: readonly string[];
  readonly folders: readonly string[];
  readonly reachedAll: boolean;
  readonly waypoints: ProfileInput["waypoints"];
  readonly written: string;
}

class TooManyLinks extends Data.TaggedError("TooManyLinks")<{
  readonly written: string;
}> {}

const notAFolder = (at: string) =>
  PlatformError.systemError({
    _tag: "BadResource",
    module: "FileSystem",
    method: "lstat",
    pathOrDescriptor: at,
    description: "a name follows something that is not a folder",
  });

export const followLinks = Effect.fnUntraced(function* lookup(written: string) {
  const endLinks: string[] = [];
  const folders: string[] = [];
  const waypoints: ProfileInput["waypoints"][number][] = [];
  let reachedAll = true;
  let here: Walker = { at: "/", links: 0, names: written.split("/") };

  while (here.names.length > 0) {
    const step = yield* stepFrom(typeIfThere, here);

    if (step._tag === "NotFolder") {
      return yield* notAFolder(step.at);
    }

    if (step._tag === "TooManyLinks") {
      return yield* new TooManyLinks({ written });
    }

    if (step._tag === "Up") {
      waypoints.push({ at: here.at, written });
    }

    if (step._tag === "Followed") {
      waypoints.push({ at: step.link, written });

      if (isLastName(here.names.slice(1))) {
        endLinks.push(step.link);
      }
    }

    if (step._tag !== "Stayed" && step._tag !== "Up") {
      folders.push(here.at);
    }

    reachedAll &&= step._tag !== "Missing";

    here = step.next;
  }

  return {
    end: here.at,
    endLinks,
    folders,
    reachedAll,
    waypoints,
    written,
  } satisfies Lookup;
});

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
