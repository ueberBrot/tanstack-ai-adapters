import * as Arr from "effect/Array";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { pipe } from "effect/Function";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";

import { Platform } from "../platform/platform.ts";
import { RulesRefused } from "../platform/rules.ts";
import { canonicalPath, lstatIfThere, withCanonicalParent } from "./disk.ts";

class OutsideWorkspace extends Data.TaggedError("OutsideWorkspace")<{
  readonly path: string;
  readonly provider: string;
}> {
  override get message() {
    return `${this.provider}: ${JSON.stringify(this.path)} is outside the sandbox workspace or on its deny list`;
  }
}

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

const linkLimit = 32;

interface Lookup {
  readonly end: string;
  readonly endLinks: readonly string[];
  readonly folders: readonly string[];
  readonly waypoints: readonly string[];
}

const noLookup: Lookup = { end: "/", endLinks: [], folders: [], waypoints: [] };

const namesOf = (path: string) =>
  path.split("/").filter((name) => name !== "" && name !== ".");

const lookupFrom: (
  passed: Lookup,
  names: readonly string[],
  links: number
) => Effect.Effect<
  Option.Option<Lookup>,
  PlatformError,
  FileSystem.FileSystem | Path.Path
> = Effect.fnUntraced(function* lookup(passed, names, links) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const { end, endLinks, waypoints } = passed;
  const [name, ...rest] = names;

  if (name === undefined) {
    return Option.some(passed);
  }

  if (name === "..") {
    return yield* lookupFrom(
      { ...passed, end: paths.dirname(end), waypoints: [...waypoints, end] },
      rest,
      links
    );
  }

  const next = paths.join(end, name);
  const folders = [...passed.folders, end];
  const info = yield* lstatIfThere(next);

  if (Option.isNone(info) || info.value.type !== "SymbolicLink") {
    return yield* lookupFrom({ ...passed, end: next, folders }, rest, links);
  }

  if (links >= linkLimit) {
    return Option.none();
  }

  const target = yield* fs.readLink(next);

  return yield* lookupFrom(
    {
      end: target.startsWith("/") ? "/" : end,
      endLinks: rest.length === 0 ? [...endLinks, next] : endLinks,
      waypoints: [...waypoints, next],
      folders,
    },
    [...namesOf(target), ...rest],
    links + 1
  );
});

export const lookupOf = (path: string) =>
  lookupFrom(noLookup, namesOf(path), 0);

const isInAnyOnDisk = (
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

export const addedWriteFolders = Effect.fnUntraced(function* added(
  entries: readonly string[],
  own: readonly string[]
) {
  const path = yield* Path.Path;
  const platform = yield* Platform;

  const found = Arr.getSomes(yield* pipe(entries, Effect.forEach(lookupOf)));

  const unique = Arr.dedupeWith(
    found,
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

const completeLookupOf = Effect.fnUntraced(function* lookupOrRefuse(
  entry: string
) {
  const { name } = yield* Platform;

  return yield* Effect.fromOption(
    yield* lookupOf(entry),
    () =>
      new RulesRefused({
        message: `${name}: ${JSON.stringify(entry)} leads through more than ${linkLimit} symbolic links: name the path that they lead to`,
      })
  );
});

export const deniedPaths = Effect.fnUntraced(function* denied(
  entries: readonly string[]
) {
  const path = yield* Path.Path;

  const lookups = yield* pipe(
    Arr.dedupe(entries.flatMap((entry) => [path.resolve(entry), entry])),
    Effect.forEach(completeLookupOf)
  );

  const ends = lookups.map(({ end }) => end);

  return {
    paths: Arr.dedupe([
      ...lookups.flatMap(({ endLinks }) => endLinks),
      ...ends,
      ...(yield* pipe(ends, Effect.forEach(canonicalPath))),
    ]),
    waypoints: lookups.flatMap(({ waypoints }) => waypoints),
  };
});

export const makeWorkspacePaths = Effect.fnUntraced(function* workspacePaths(
  virtualRoot: string,
  root: string,
  home: string,
  denied: readonly string[]
) {
  const path = yield* Path.Path;
  const platform = yield* Platform;
  const { name: provider } = platform;
  const virtualRoots = [virtualRoot, path.resolve("/", virtualRoot)];

  const inSandbox = (host: string) =>
    isWithin(path, root, host) || isWithin(path, home, host);

  const toHost = (input: string) => {
    if (
      path.isAbsolute(input) &&
      (isWithin(path, root, input) || isWithin(path, home, input))
    ) {
      return Effect.succeed(path.resolve(input));
    }

    const named = virtualRoots.find(
      (at) => input === at || input.startsWith(`${at}/`)
    );

    const below = input.slice(named?.length ?? 0);

    return Effect.fromOption(
      path.resolveWithin(root, below.replace(/^\/+/u, "")),
      () => new OutsideWorkspace({ path: input, provider })
    );
  };

  const isDenied = (host: string) =>
    isInAnyOnDisk(platform, path, denied, host);

  const check = (input: string, resolved: string) =>
    inSandbox(resolved) && !isDenied(resolved)
      ? Effect.void
      : Effect.fail(new OutsideWorkspace({ path: input, provider }));

  const watchRootOf = (folder: string) =>
    isWithin(path, home, folder) ? home : root;

  const watchedPath = (folder: string, relative: string) => {
    const host = path.join(watchRootOf(folder), relative);
    const below = host.split(path.sep).slice(folder.split(path.sep).length);

    return below.length > 0 &&
      isWithinOnDisk(platform, path, folder, host) &&
      !isDenied(host)
      ? Option.some(below.join(path.sep))
      : Option.none<string>();
  };

  const followWith = Effect.fnUntraced(function* followPath(
    resolve: typeof canonicalPath,
    input: string
  ) {
    const resolved = yield* resolve(yield* toHost(input));

    yield* check(input, resolved);

    return resolved;
  });

  return {
    follow: (input: string) => followWith(canonicalPath, input),
    followToEntry: (input: string) => followWith(withCanonicalParent, input),
    toHost,
    watchRootOf,
    watchedPath,
  };
});
