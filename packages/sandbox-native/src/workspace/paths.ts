import * as Arr from "effect/Array";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { pipe } from "effect/Function";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";

import { Platform } from "../platform/platform.ts";
import { RulesRefused } from "../platform/rules.ts";
import type { ProfileInput } from "../platform/rules.ts";
import {
  canonicalPath,
  linkLimit,
  lstatIfThere,
  withCanonicalParent,
} from "./disk.ts";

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

interface Lookup {
  readonly end: string;
  readonly endLinks: readonly string[];
  readonly folders: readonly string[];
  readonly waypoints: ProfileInput["waypoints"];
  readonly written: string;
}

const namesOf = (path: string) =>
  path.split("/").filter((name) => name !== "" && name !== ".");

const tooManyLinks = (provider: string, written: string) =>
  new RulesRefused({
    message: `${provider}: ${JSON.stringify(written)} leads through more than ${linkLimit} symbolic links: name the path that they lead to`,
  });

const lookupFrom: (
  passed: Lookup,
  names: readonly string[],
  links: number
) => Effect.Effect<
  Lookup,
  PlatformError | RulesRefused,
  FileSystem.FileSystem | Path.Path | Platform
> = Effect.fnUntraced(function* lookup(passed, names, links) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const { end, endLinks, waypoints, written } = passed;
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
    return yield* lookupFrom({ ...passed, end: next, folders }, rest, links);
  }

  if (links >= linkLimit) {
    return yield* tooManyLinks((yield* Platform).name, written);
  }

  const target = yield* fs.readLink(next);

  return yield* lookupFrom(
    {
      end: target.startsWith("/") ? "/" : end,
      endLinks: rest.length === 0 ? [...endLinks, next] : endLinks,
      waypoints: [...waypoints, { at: next, written }],
      folders,
      written,
    },
    [...namesOf(target), ...rest],
    links + 1
  );
});

export const lookupOf = (written: string) =>
  lookupFrom(
    { end: "/", endLinks: [], folders: [], waypoints: [], written },
    namesOf(written),
    0
  );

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
