import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

class OutsideWorkspace extends Data.TaggedError("OutsideWorkspace")<{
  readonly path: string;
}> {
  override get message() {
    return `seatbelt: ${JSON.stringify(this.path)} is outside the sandbox workspace or on its deny list`;
  }
}

const isWithin = (path: Path.Path, parent: string, child: string) => {
  const relative = path.relative(parent, child);

  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
};

const isNotFound = (error: { readonly reason: { readonly _tag: string } }) =>
  error.reason._tag === "NotFound";

/**
 * Resolves every symbolic link on the way to a path. Parts that do not exist
 * keep their names.
 *
 * @param path - An absolute host path.
 * @returns The canonical path.
 */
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

/**
 * Maps `SandboxFs` paths onto the workspace folder, and an absolute path in
 * the sandbox's home folder onto itself. Refuses a path that leaves both or
 * enters a denied path, also through a symbolic link.
 *
 * @param virtualRoot - The path at which the sandbox sees its workspace.
 * @param root - The canonical workspace folder.
 * @param home - The canonical home folder of the sandbox's commands.
 * @param denied - Canonical paths that the sandbox may not read.
 * @returns `follow` for operations that follow a final link, and `noFollow`
 * for those that act on the link itself.
 */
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
      if (path.isAbsolute(input) && isWithin(path, home, input)) {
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

    const check = (input: string, resolved: string) =>
      inSandbox(resolved) &&
      !denied.some((secret) => isWithin(path, secret, resolved))
        ? Effect.void
        : Effect.fail(new OutsideWorkspace({ path: input }));

    return {
      dirname: (host: string) => path.dirname(host),
      follow: (input: string) =>
        Effect.gen(function* follow() {
          const host = yield* toHost(input);

          yield* check(input, yield* canonicalPath(host));

          return host;
        }),
      noFollow: (input: string) =>
        Effect.gen(function* noFollow() {
          const host = yield* toHost(input);
          const parent = yield* canonicalPath(path.dirname(host));

          yield* check(input, path.join(parent, path.basename(host)));

          return host;
        }),
    };
  });
