import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import { pipe } from "effect/Function";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Path from "effect/Path";

import { closedFolder } from "../platform/closedFolder.ts";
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

export const lookupOf = Effect.fnUntraced(function* lookup(written: string) {
  const path = yield* Path.Path;
  const { name } = yield* Platform;

  return yield* followLinks(written).pipe(
    Effect.catchTag("TooManyLinks", () =>
      Effect.fail(tooManyLinks(name, written))
    ),
    Effect.catchReason(
      "PlatformError",
      "PermissionDenied",
      ({ pathOrDescriptor = written }) =>
        Effect.fail(
          closedFolder(name, written, path.dirname(String(pathOrDescriptor)))
        )
    )
  );
});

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

  const othersIn = (all: readonly Lookup[], { end }: Lookup) =>
    all.flatMap((other) => (isSame(other.end, end) ? [] : [other.end]));

  const free = outside.filter(
    (lookup) =>
      !lookup.waypoints.some(({ at }) =>
        isInAnyOnDisk(platform, path, othersIn(outside, lookup), at)
      )
  );

  const granted = free.filter(
    (lookup) =>
      !isInAnyOnDisk(platform, path, othersIn(free, lookup), lookup.end)
  );

  const ends = granted.map(({ end }) => end);

  return granted.length === 0
    ? []
    : [
        ...granted,
        ...outOfReach(platform, path, ends, Arr.difference(outside, granted)),
      ];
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
