import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { pipe } from "effect/Function";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { Platform } from "../platform/platform.ts";
import { patternRegex } from "../platform/rules.ts";
import { followLinks } from "./links.ts";
import type { Lookup } from "./links.ts";
import { lookupOf, nameOnDisk } from "./paths.ts";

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

  const lookups = yield* pipe(
    Arr.dedupe(entries.flatMap((entry) => [path.resolve(entry), entry])),
    Effect.forEach(lookupOf)
  );

  return pathsAndWaypoints(lookups);
});

const linkedLookup = (written: string) =>
  followLinks(written).pipe(
    Effect.map(Option.liftPredicate(({ waypoints }) => waypoints.length > 0)),
    Effect.catchTag("TooManyLinks", () => Effect.succeedNone),
    Effect.catchReason("PlatformError", "BadResource", () => Effect.succeedNone)
  );

const withoutFirstLink = ({ end, endLinks, waypoints, ...rest }: Lookup) => {
  const isLater = (at: string) => at !== rest.written;

  return {
    ...rest,
    end,
    endLinks: endLinks.filter(isLater),
    waypoints: waypoints.filter(({ at }) => isLater(at)),
    written: end,
  };
};

const linkedMatches = Effect.fnUntraced(function* matchesIn(
  folder: string,
  pattern: string
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* Platform;

  const matcher = new RegExp(
    `^${patternRegex(nameOnDisk(platform, pattern))}$`,
    "u"
  );

  const names = yield* fs.readDirectory(folder).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])),
    Effect.catchReason("PlatformError", "BadResource", () => Effect.succeed([]))
  );

  return yield* pipe(
    names.filter((name) => matcher.test(nameOnDisk(platform, name))),
    Effect.forEach((name) =>
      linkedLookup(path.join(folder, name)).pipe(
        Effect.map(Option.map(withoutFirstLink))
      )
    )
  );
});

const linkedLookups = Effect.fnUntraced(function* lookupsOf(
  root: string,
  pattern: string
) {
  const path = yield* Path.Path;
  const target = path.join(root, pattern);

  if (!pattern.includes("*")) {
    return [yield* linkedLookup(target)];
  }

  const folder = path.dirname(target);
  const linkedFolder = yield* linkedLookup(folder);

  return Option.isSome(linkedFolder)
    ? [linkedFolder]
    : yield* linkedMatches(folder, path.basename(target));
});

export const deniedThroughLinks = Effect.fnUntraced(function* throughLinks(
  roots: readonly string[],
  patterns: readonly string[]
) {
  const lookups = yield* pipe(
    Arr.cartesian(roots, patterns),
    Effect.forEach(([root, pattern]) => linkedLookups(root, pattern))
  );

  return pathsAndWaypoints(Arr.getSomes(lookups.flat()));
});
