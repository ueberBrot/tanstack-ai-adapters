import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Filter from "effect/Filter";
import { pipe } from "effect/Function";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Path from "effect/Path";

import { Platform } from "../platform/platform.ts";
import { ignoringCase, RulesRefused } from "../platform/rules.ts";
import { linkLimit } from "./disk.ts";
import { followLinks } from "./links.ts";
import type { Lookup } from "./links.ts";

export const isWithin = (path: Path.Path, parent: string, child: string) =>
  Option.isSome(path.resolveWithin(parent, path.relative(parent, child)));

const nameOnDisk = ({ ignoresCase }: Platform["Service"], path: string) =>
  ignoresCase ? ignoringCase(path) : path;

export const isWithinOnDisk = (
  platform: Platform["Service"],
  path: Path.Path,
  parent: string,
  child: string
) => isWithin(path, nameOnDisk(platform, parent), nameOnDisk(platform, child));

const tooManyLinks = (provider: string, written: string) =>
  new RulesRefused({
    message: `${provider}: ${JSON.stringify(written)} leads through more than ${linkLimit} symbolic links: name the path that they lead to`,
  });

export const lookupOf = (written: string) =>
  followLinks(written).pipe(
    Effect.catchTag("TooManyLinks", () =>
      Platform.use(({ name }) => Effect.fail(tooManyLinks(name, written)))
    )
  );

export const isInAnyOnDisk = (
  platform: Platform["Service"],
  path: Path.Path,
  areas: readonly string[],
  child: string
) => areas.some((area) => isWithinOnDisk(platform, path, area, child));

const isSameOnDisk =
  (platform: Platform["Service"]) => (one: string, other: string) =>
    nameOnDisk(platform, one) === nameOnDisk(platform, other);

const reaches = (
  platform: Platform["Service"],
  path: Path.Path,
  areas: readonly string[],
  { end, folders }: Lookup
) =>
  [...folders, end].some((folder) =>
    isInAnyOnDisk(platform, path, areas, folder)
  );

const fewerWaypoints = Order.mapInput(
  Order.Number,
  ({ waypoints }: Lookup) => waypoints.length
);

const outOfReach = (
  platform: Platform["Service"],
  path: Path.Path,
  areas: readonly string[],
  lookups: readonly Lookup[]
): readonly Lookup[] => {
  const isSame = isSameOnDisk(platform);

  const outside = lookups.filter(
    (lookup) => !reaches(platform, path, areas, lookup)
  );

  const [free, waiting] = Arr.partition(
    outside,
    Filter.fromPredicate((lookup) => {
      const others = outside.flatMap(({ end }) =>
        isSame(end, lookup.end) ? [] : [end]
      );

      return !reaches(platform, path, others, lookup);
    })
  );

  const ends = free.map(({ end }) => end);

  return free.length === 0
    ? []
    : [...free, ...outOfReach(platform, path, ends, waiting)];
};

export const addedWriteFolders = Effect.fnUntraced(function* writeFolders(
  entries: readonly string[],
  own: readonly string[],
  sources: readonly string[]
) {
  const path = yield* Path.Path;
  const platform = yield* Platform;
  const isSame = isSameOnDisk(platform);
  const found = yield* pipe(entries, Effect.forEach(lookupOf));

  const added = Arr.dedupeWith(
    outOfReach(
      platform,
      path,
      [...own, ...sources],
      found.toSorted(fewerWaypoints)
    ),
    (one, other) => isSame(one.end, other.end)
  );

  const listed = added.map(({ end }) => end);

  const ends = Arr.dedupeWith(
    found.map(({ end }) => end),
    isSame
  );

  return {
    added,
    nested: Arr.differenceWith(isSame)(ends, listed).filter((end) =>
      isInAnyOnDisk(platform, path, [...own, ...listed], end)
    ),
  };
});

export const deniedPaths = Effect.fnUntraced(function* denied(
  entries: readonly string[]
) {
  const path = yield* Path.Path;

  const lookups = yield* pipe(
    Arr.dedupe(entries.flatMap((entry) => [path.resolve(entry), entry])),
    Effect.forEach(lookupOf)
  );

  return {
    paths: Arr.dedupe(
      lookups.flatMap(({ end, endLinks, written }) => [
        written,
        ...endLinks,
        end,
      ])
    ),
    waypoints: lookups.flatMap(({ waypoints }) => waypoints),
  };
});
