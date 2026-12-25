import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Predicate from "effect/Predicate";

import type { ProfileInput } from "../platform/rules.ts";
import { systemFailure } from "../platform/systemFailure.ts";
import { linkLimit, typeIfThere } from "./disk.ts";
import type { TypeAt } from "./disk.ts";
import { isLastName, stepFrom } from "./linkStep.ts";
import type { Step, Walker } from "./linkStep.ts";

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

const notAFolder = (at: string, written: string) =>
  systemFailure("BadResource", {
    module: "FileSystem",
    method: "lstat",
    pathOrDescriptor: at,
    description: `${JSON.stringify(written)} leads through a path that is not a folder`,
  });

interface Trail {
  readonly endLinks: string[];
  readonly folders: string[];
  readonly waypoints: string[];
  reachedAll: boolean;
}

const track = (
  trail: Trail,
  here: Walker,
  step: Exclude<Step, { readonly _tag: "NotFolder" | "TooManyLinks" }>
) => {
  const isUp = Predicate.isTagged(step, "Up");

  if (isUp) {
    trail.waypoints.push(here.at);
  }

  if (Predicate.isTagged(step, "Followed")) {
    trail.waypoints.push(step.link);

    if (isLastName(here.names.slice(1))) {
      trail.endLinks.push(step.link);
    }
  }

  if (!Predicate.isTagged(step, "Stayed") && !isUp) {
    trail.folders.push(here.at);
  }

  trail.reachedAll &&= !Predicate.isTagged(step, "Missing");
};

export const followLinks = Effect.fnUntraced(function* lookup(
  written: string,
  typeOf: TypeAt = typeIfThere
) {
  const trail: Trail = {
    endLinks: [],
    folders: [],
    reachedAll: true,
    waypoints: [],
  };

  let here: Walker = {
    at: "/",
    links: 0,
    names: written.split("/").filter((name) => name !== "" && name !== "."),
  };

  while (here.names.length > 0) {
    const step = yield* stepFrom(typeOf, here);

    if (Predicate.isTagged(step, "NotFolder")) {
      return yield* notAFolder(step.at, written);
    }

    if (Predicate.isTagged(step, "TooManyLinks")) {
      return yield* new TooManyLinks({ written });
    }

    track(trail, here, step);

    here = step.next;
  }

  return {
    written,
    end: here.at,
    endLinks: trail.endLinks,
    folders: trail.folders,
    reachedAll: trail.reachedAll,
    waypoints: trail.waypoints.map((at) => ({ at, written })),
  } satisfies Lookup;
});

const failedRealPath = (
  reason: "BadResource" | "NotFound",
  path: string,
  description?: string
) =>
  systemFailure(reason, {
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
