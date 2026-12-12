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
