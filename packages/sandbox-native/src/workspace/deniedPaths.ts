import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import { pipe } from "effect/Function";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { Platform } from "../platform/platform.ts";
import { typeIfSeen, typeIfThere } from "./disk.ts";
import { followLinks } from "./links.ts";
import type { Lookup } from "./links.ts";
import { isWithinOnDisk, lookupOf } from "./paths.ts";

const pathsAndWaypoints = (lookups: readonly Lookup[]) => ({
  paths: Arr.dedupe(
    lookups.flatMap(({ end, endLinks, written }) => [written, ...endLinks, end])
  ),
  waypoints: lookups.flatMap(({ waypoints }) => waypoints),
});

export const deniedPaths = Effect.fnUntraced(function* denied(
  entries: readonly string[]
) {
  const path = yield* Path.Path;
  const { refusesLinks } = yield* Platform;
  const typeOf = refusesLinks ? typeIfSeen : typeIfThere;

  const lookups = yield* pipe(
    Arr.dedupe(entries.flatMap((entry) => [path.resolve(entry), entry])),
    Effect.forEach((entry) => lookupOf(entry, typeOf))
  );

  return pathsAndWaypoints(lookups);
});

const lookupIfReached = (written: string) =>
  followLinks(written).pipe(
    Effect.asSome,
    Effect.catchTag("TooManyLinks", () => Effect.succeedNone),
    Effect.catchReason("PlatformError", "BadResource", () => Effect.succeedNone)
  );

export const deniedThroughLinks = Effect.fnUntraced(function* throughLinks(
  roots: readonly string[],
  patterns: readonly string[],
  keptWritable: readonly string[]
) {
  const path = yield* Path.Path;
  const platform = yield* Platform;

  const holdsAny = (folders: readonly string[], end: string) =>
    folders.some((folder) => isWithinOnDisk(platform, path, end, folder));

  const lookups = yield* pipe(
    Arr.cartesian(roots, platform.refusesLinks ? [] : patterns),
    Effect.forEach(
      Effect.fnUntraced(function* linkedArea([root, pattern]) {
        const found = yield* lookupIfReached(
          path.join(
            root,
            pattern.includes("*") ? path.dirname(pattern) : pattern
          )
        );

        return Option.toArray(found).filter(
          ({ end, waypoints }) =>
            waypoints.length > 0 && !holdsAny([root, ...keptWritable], end)
        );
      })
    )
  );

  return pathsAndWaypoints(lookups.flat());
});
