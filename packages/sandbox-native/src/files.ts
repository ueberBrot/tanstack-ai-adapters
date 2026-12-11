import type { SandboxFs } from "@tanstack/ai-sandbox";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

import type { makeWorkspacePaths } from "./workspace.ts";

/** The path checks of one sandbox's workspace. */
export type WorkspacePaths = Effect.Success<
  ReturnType<typeof makeWorkspacePaths>
>;

/** Runs a file operation as a Promise that rejects once the signal aborts. */
export type Runner = <A, E>(
  effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
  signal?: AbortSignal
) => Promise<A>;

const statTypes = {
  BlockDevice: "other",
  CharacterDevice: "other",
  Directory: "dir",
  FIFO: "other",
  File: "file",
  Socket: "other",
  SymbolicLink: "symlink",
  Unknown: "other",
} as const satisfies Record<FileSystem.File.Type, string>;

const isNotFound = (error: PlatformError.PlatformError) =>
  error.reason._tag === "NotFound";

const encoder = new TextEncoder();

const toStat = (info: FileSystem.File.Info) => {
  const type = statTypes[info.type];

  return type === "file"
    ? { mode: info.mode, size: Number(info.size), type }
    : { mode: info.mode, type };
};

/**
 * Builds the `SandboxFs` of a sandbox. The host reads and writes the files,
 * so every path is checked against the workspace first.
 *
 * @param paths - The sandbox's workspace paths.
 * @param run - Runs an operation as a Promise.
 * @returns The file operations.
 */
export const makeSandboxFs = (paths: WorkspacePaths, run: Runner) => {
  const { follow, noFollow } = paths;

  return {
    exists: async (path, options) =>
      await run(
        Effect.gen(function* exists() {
          const fs = yield* FileSystem.FileSystem;

          return yield* follow(path).pipe(
            Effect.flatMap((host) => fs.exists(host)),
            Effect.catchTag("OutsideWorkspace", () => Effect.succeed(false))
          );
        }),
        options?.signal
      ),
    list: async (path, options) =>
      await run(
        Effect.gen(function* list() {
          const fs = yield* FileSystem.FileSystem;
          const entries = yield* fs.readDirectoryEntries(yield* follow(path));
          const base = path.replace(/\/$/u, "");

          return entries.map(({ name, type }) => ({
            name,
            path: `${base}/${name}`,
            type: type === "Directory" ? ("dir" as const) : ("file" as const),
          }));
        }),
        options?.signal
      ),
    lstat: async (path, options) =>
      await run(
        Effect.gen(function* lstat() {
          const fs = yield* FileSystem.FileSystem;

          return yield* fs.lstat(yield* noFollow(path)).pipe(
            Effect.map(toStat),
            Effect.catchIf(isNotFound, () => Effect.succeed(undefined))
          );
        }),
        options?.signal
      ),
    mkdir: async (path, options) => {
      await run(
        Effect.gen(function* mkdir() {
          const fs = yield* FileSystem.FileSystem;

          yield* fs.makeDirectory(yield* follow(path), { recursive: true });
        }),
        options?.signal
      );
    },
    read: async (path, options) =>
      await run(
        Effect.gen(function* read() {
          const fs = yield* FileSystem.FileSystem;

          return yield* fs.readFileString(yield* follow(path));
        }),
        options?.signal
      ),
    readBytes: async (path, options) =>
      await run(
        Effect.gen(function* readBytes() {
          const fs = yield* FileSystem.FileSystem;

          return yield* fs.readFile(yield* follow(path));
        }),
        options?.signal
      ),
    remove: async (path, options) => {
      await run(
        Effect.gen(function* remove() {
          const fs = yield* FileSystem.FileSystem;

          yield* fs.remove(yield* noFollow(path), {
            force: true,
            recursive: true,
          });
        }),
        options?.signal
      );
    },
    rename: async (from, to, options) => {
      await run(
        Effect.gen(function* rename() {
          const fs = yield* FileSystem.FileSystem;

          yield* fs.rename(yield* noFollow(from), yield* noFollow(to));
        }),
        options?.signal
      );
    },
    write: async (path, data, options) => {
      await run(
        Effect.gen(function* write() {
          const fs = yield* FileSystem.FileSystem;
          const host = yield* follow(path);

          yield* fs.makeDirectory(paths.dirname(host), { recursive: true });

          yield* fs.writeFile(
            host,
            data instanceof Uint8Array ? data : encoder.encode(data)
          );
        }),
        options?.signal
      );
    },
  } satisfies SandboxFs;
};
