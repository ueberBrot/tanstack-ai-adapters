import * as Arr from "effect/Array";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";

import { Platform } from "../platform/platform.ts";

class OutsideWorkspace extends Data.TaggedError("OutsideWorkspace")<{
  readonly path: string;
  readonly provider: string;
}> {
  override get message() {
    return `${this.provider}: ${JSON.stringify(this.path)} is outside the sandbox workspace or on its deny list`;
  }
}

export const isWithin = (path: Path.Path, parent: string, child: string) => {
  const relative = path.relative(parent, child);

  return (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
};

const nameOnDisk = ({ ignoresCase }: Platform["Service"], path: string) =>
  ignoresCase ? path.normalize("NFD").toLowerCase() : path;

export const isWithinOnDisk = (
  platform: Platform["Service"],
  path: Path.Path,
  parent: string,
  child: string
) => isWithin(path, nameOnDisk(platform, parent), nameOnDisk(platform, child));

const isNotFound = (error: { readonly reason: { readonly _tag: string } }) =>
  error.reason._tag === "NotFound";

export const canonicalPath = (path: string) =>
  Effect.gen(function* canonical() {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const missing: string[] = [];
    let existing = path;

    for (;;) {
      const resolved = yield* fs.realPath(existing).pipe(
        Effect.map((real) => ({ real })),
        Effect.catchIf(isNotFound, () => Effect.succeed(undefined))
      );

      if (resolved !== undefined) {
        return paths.join(resolved.real, ...missing.toReversed());
      }

      const parent = paths.dirname(existing);

      if (parent === existing) {
        return path;
      }

      missing.push(paths.basename(existing));

      existing = parent;
    }
  });

const linkLimit = 32;

interface Lookup {
  readonly end: string;
  readonly folders: readonly string[];
}

const lstatIfThere = (path: string) =>
  Effect.gen(function* lstat() {
    const fs = yield* FileSystem.FileSystem;

    return yield* fs.lstat(path).pipe(
      Effect.map(Option.some),
      Effect.catchIf(isNotFound, () => Effect.succeed(Option.none()))
    );
  });

const lookupFrom = (
  current: string,
  names: readonly string[],
  links: number,
  folders: readonly string[]
): Effect.Effect<
  Option.Option<Lookup>,
  PlatformError,
  FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function* lookup() {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const [name, ...rest] = names;

    if (name === undefined) {
      return Option.some({ end: current, folders });
    }

    if (name === "" || name === ".") {
      return yield* lookupFrom(current, rest, links, folders);
    }

    if (name === "..") {
      return yield* lookupFrom(paths.dirname(current), rest, links, folders);
    }

    const next = paths.join(current, name);
    const seen = [...folders, current];
    const info = yield* lstatIfThere(next);

    if (Option.isNone(info) || info.value.type !== "SymbolicLink") {
      return yield* lookupFrom(next, rest, links, seen);
    }

    if (links >= linkLimit) {
      return Option.none();
    }

    const target = yield* fs.readLink(next);

    return yield* lookupFrom(
      target.startsWith("/") ? "/" : current,
      [...target.split("/"), ...rest],
      links + 1,
      seen
    );
  });

const lookupOf = (path: string) => lookupFrom("/", path.split("/"), 0, []);

const isInAnyOnDisk = (
  platform: Platform["Service"],
  path: Path.Path,
  areas: readonly string[],
  child: string
) => areas.some((area) => isWithinOnDisk(platform, path, area, child));

const writeFolderOf = (entry: string) =>
  lookupOf(entry).pipe(
    Effect.map(Option.map((lookup) => ({ ...lookup, entry })))
  );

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

export const addedWriteFolders = (
  entries: readonly string[],
  own: readonly string[]
) =>
  Effect.gen(function* added() {
    const path = yield* Path.Path;
    const platform = yield* Platform;

    const found = Arr.getSomes(yield* Effect.all(entries.map(writeFolderOf)));

    const unique = Arr.dedupeWith(
      found,
      (one, other) =>
        nameOnDisk(platform, one.end) === nameOnDisk(platform, other.end)
    );

    return unique
      .filter(
        (lookup) =>
          !reaches(
            platform,
            path,
            [...own, ...endsOfOthers(unique, lookup)],
            lookup
          )
      )
      .map(({ end, entry }) => ({ resolved: end, written: entry }));
  });

export const withCanonicalParent = (path: string) =>
  Effect.gen(function* canonicalParent() {
    const paths = yield* Path.Path;

    return paths.join(
      yield* canonicalPath(paths.dirname(path)),
      paths.basename(path)
    );
  });

export const makeWorkspacePaths = (
  virtualRoot: string,
  root: string,
  home: string,
  denied: readonly string[]
) =>
  Effect.gen(function* workspacePaths() {
    const path = yield* Path.Path;
    const platform = yield* Platform;
    const { name: provider } = platform;

    const inSandbox = (host: string) =>
      isWithin(path, root, host) || isWithin(path, home, host);

    const toHost = (input: string) => {
      if (
        path.isAbsolute(input) &&
        (isWithin(path, root, input) || isWithin(path, home, input))
      ) {
        return Effect.succeed(path.resolve(input));
      }

      const relative =
        input === virtualRoot || input.startsWith(`${virtualRoot}/`)
          ? input.slice(virtualRoot.length + 1)
          : input.replace(/^\/+/u, "");

      const host = path.resolve(root, relative);

      return isWithin(path, root, host)
        ? Effect.succeed(host)
        : Effect.fail(new OutsideWorkspace({ path: input, provider }));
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
