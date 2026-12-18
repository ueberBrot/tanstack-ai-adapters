import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import { pipe } from "effect/Function";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Path from "effect/Path";

import { Platform } from "../platform/platform.ts";
import { RulesRefused } from "../platform/rules.ts";
import { linkLimit } from "./disk.ts";
import { followLinks } from "./links.ts";
import type { Lookup } from "./links.ts";

export const isWithin = (path: Path.Path, parent: string, child: string) =>
  Option.isSome(path.resolveWithin(parent, path.relative(parent, child)));

const nameOnDisk = ({ ignoresCase }: Platform["Service"], path: string) =>
  ignoresCase ? path.normalize("NFD").toLowerCase() : path;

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

const endsOfOthers = (lookups: readonly Lookup[], lookup: Lookup) =>
  lookups.flatMap((other) => (other === lookup ? [] : [other.end]));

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

export const addedWriteFolders = Effect.fnUntraced(function* added(
  entries: readonly string[],
  own: readonly string[]
) {
  const path = yield* Path.Path;
  const platform = yield* Platform;
  const found = yield* pipe(entries, Effect.forEach(lookupOf));

  const unique = Arr.dedupeWith(
    found.toSorted(fewerWaypoints),
    (one, other) =>
      nameOnDisk(platform, one.end) === nameOnDisk(platform, other.end)
  );

  return unique.filter(
    (lookup) =>
      !reaches(
        platform,
        path,
        [...own, ...endsOfOthers(unique, lookup)],
        lookup
      )
  );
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
