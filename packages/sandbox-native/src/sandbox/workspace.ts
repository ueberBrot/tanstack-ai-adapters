import * as Arr from "effect/Array";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

export class OutsideWorkspace extends Data.TaggedError("OutsideWorkspace")<{
  readonly path: string;
}> {
  override get message() {
    return `seatbelt: ${JSON.stringify(this.path)} is outside the sandbox workspace or on its deny list`;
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

const caseFolded = (path: string) => path.normalize("NFD").toLowerCase();

const isWithinOnDisk = (path: Path.Path, parent: string, child: string) =>
  isWithin(path, caseFolded(parent), caseFolded(child));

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

const lookupOf = (path: string) =>
  Effect.gen(function* lookup() {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const folders: string[] = [];
    let names = path.split("/");
    let current = "/";
    let links = 0;

    while (names.length > 0) {
      const [name = "", ...rest] = names;

      names = rest;

      if (name === "..") {
        current = paths.dirname(current);
      } else if (name !== "" && name !== ".") {
        folders.push(current);

        const next = paths.join(current, name);

        const info = yield* fs.lstat(next).pipe(
          Effect.map(Option.some),
          Effect.catchIf(isNotFound, () => Effect.succeed(Option.none()))
        );

        if (Option.isNone(info)) {
          return Option.some<Lookup>({
            end: paths.join(next, ...names),
            folders,
          });
        }

        if (info.value.type === "SymbolicLink") {
          links += 1;

          if (links > linkLimit) {
            return Option.none<Lookup>();
          }

          const target = yield* fs.readLink(next);

          names = [...target.split("/"), ...names];

          current = target.startsWith("/") ? "/" : current;
        } else {
          current = next;
        }
      }
    }

    return Option.some<Lookup>({ end: current, folders });
  });

const reaches = (path: Path.Path, areas: readonly string[], lookup: Lookup) =>
  [...lookup.folders, lookup.end].some((folder) =>
    areas.some((area) => isWithinOnDisk(path, area, folder))
  );

export const addedWriteFolders = (
  entries: readonly string[],
  own: readonly string[]
) =>
  Effect.gen(function* added() {
    const path = yield* Path.Path;

    const found = Arr.getSomes(
      yield* Effect.all(
        entries.map((entry) =>
          lookupOf(entry).pipe(
            Effect.map(Option.map((lookup) => ({ ...lookup, entry })))
          )
        )
      )
    );

    const unique = found.filter(
      (lookup, at) =>
        found.findIndex(
          (other) => caseFolded(other.end) === caseFolded(lookup.end)
        ) === at
    );

    return unique
      .filter((lookup) => {
        const others = unique.filter((other) => other !== lookup);

        return !reaches(
          path,
          [...own, ...others.map(({ end }) => end)],
          lookup
        );
      })
      .map(({ entry }) => entry);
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
        : Effect.fail(new OutsideWorkspace({ path: input }));
    };

    const isDenied = (host: string) =>
      denied.some((secret) => isWithinOnDisk(path, secret, host));

    const check = (input: string, resolved: string) =>
      inSandbox(resolved) && !isDenied(resolved)
        ? Effect.void
        : Effect.fail(new OutsideWorkspace({ path: input }));

    const watchedFrom = (folder: string) => {
      const watchRoot = isWithin(path, home, folder) ? home : root;

      return {
        inFolder: (relative: string) => {
          const host = path.join(watchRoot, relative);

          const below = host
            .split(path.sep)
            .slice(folder.split(path.sep).length);

          return below.length > 0 &&
            isWithinOnDisk(path, folder, host) &&
            !isDenied(host)
            ? Option.some(below.join(path.sep))
            : Option.none<string>();
        },
        watchRoot,
      };
    };

    const follow = (input: string) =>
      Effect.gen(function* followPath() {
        const resolved = yield* canonicalPath(yield* toHost(input));

        yield* check(input, resolved);

        return resolved;
      });

    return { follow, toHost, watchedFrom };
  });
