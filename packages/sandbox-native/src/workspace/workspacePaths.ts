import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { Platform } from "../platform/platform.ts";
import { canonicalPath, withCanonicalParent } from "./links.ts";
import { isInAnyOnDisk, isWithin, isWithinOnDisk } from "./paths.ts";

class OutsideWorkspace extends Data.TaggedError("OutsideWorkspace")<{
  readonly path: string;
  readonly provider: string;
}> {
  override get message() {
    return `${this.provider}: ${JSON.stringify(this.path)} is outside the sandbox workspace or on its deny list`;
  }
}

export const createWorkspacePaths = Effect.fnUntraced(function* workspacePaths(
  virtualRoot: string,
  dir: Option.Option<string>,
  root: string,
  home: string,
  denied: readonly string[]
) {
  const path = yield* Path.Path;
  const platform = yield* Platform;
  const { name: provider } = platform;

  const namesOfRoot = [
    ...Option.toArray(dir),
    virtualRoot,
    path.resolve("/", virtualRoot),
  ];

  const inSandbox = (host: string) =>
    isWithin(path, root, host) || isWithin(path, home, host);

  const toHost = (input: string) => {
    if (
      path.isAbsolute(input) &&
      (isWithin(path, root, input) || isWithin(path, home, input))
    ) {
      return Effect.succeed(path.resolve(input));
    }

    const named = namesOfRoot.find(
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

export type WorkspacePaths = Effect.Success<
  ReturnType<typeof createWorkspacePaths>
>;
