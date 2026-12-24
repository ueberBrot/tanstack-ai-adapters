import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { identity } from "effect/Function";
import type * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Predicate from "effect/Predicate";

import { typeLookup, walkTo } from "../../src/bubblewrap/walk.ts";
import { pathOnDisk } from "../../src/workspace/links.ts";
import { addedWriteFolders, deniedPaths } from "../../src/workspace/paths.ts";
import { hostWithCommands, hostWithPlatform } from "../sandbox.test-utils.ts";

const outcome = (
  effect: Effect.Effect<
    string,
    PlatformError.PlatformError,
    FileSystem.FileSystem | Path.Path
  >
) =>
  Effect.match(effect, {
    onFailure: ({ reason }) => reason._tag,
    onSuccess: identity,
  });

const walked = Effect.fnUntraced(function* walkedTo(link: string) {
  const found = yield* walkTo(yield* typeLookup, [], link);

  if (Predicate.isTagged(found, "There")) {
    return found.at;
  }

  return Predicate.isTagged(found, "Blocked") ? "BadResource" : "NotFound";
});

describe("a symbolic link whose target names something below a file, or goes up from one", () => {
  it.live("names both the denied path and the file blocking it", () =>
    Effect.gen(function* deniedBelowFile() {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const file = `${root}/file`;
      const written = `${root}/alias/secret`;

      yield* fs.writeFileString(file, "");

      yield* fs.symlink(file, `${root}/alias`);

      const error = yield* Effect.flip(deniedPaths([written]));

      expect(error).toHaveProperty("reason._tag", "BadResource");

      expect(error).toHaveProperty("reason.pathOrDescriptor", file);

      expect(error.message).toContain(written);
    }).pipe(Effect.provide(hostWithPlatform))
  );

  it.live(
    "gives an entry inside a folder of the sandbox the relative deny rules, but not one that a link there leads outside",
    () =>
      Effect.gen(function* entriesInside() {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const own = `${root}/own`;

        yield* fs.makeDirectory(`${root}/outside`);

        yield* fs.makeDirectory(own);

        yield* fs.symlink(`${root}/outside`, `${own}/link`);

        expect(
          yield* addedWriteFolders(
            [`${own}/link`, `${own}/link/new`, `${own}/new`],
            [own]
          )
        ).toStrictEqual({ added: [], nested: [`${own}/new`] });
      }).pipe(Effect.provide(hostWithPlatform))
  );

  it.live.each([
    "file/../folder",
    "file/folder",
    "file/",
    "file/.",
    "missing/../folder",
    "folder/../file",
    "folder/./inner/..",
    "folder//inner",
  ])(
    "leads pathOnDisk and walkTo where realpath leads, for the target %s",
    Effect.fnUntraced(function* leadsPathondiskAndWalkto(target) {
      const { real, reached } = yield* Effect.gen(
        function* resolveLikeRealpath() {
          const fs = yield* FileSystem.FileSystem;
          const world = yield* fs.makeTempDirectoryScoped({ prefix: "links-" });

          yield* fs.writeFileString(`${world}/file`, "");

          yield* fs.makeDirectory(`${world}/folder/inner`, { recursive: true });

          yield* fs.symlink(target, `${world}/link`);

          return {
            real: yield* outcome(fs.realPath(`${world}/link`)),
            reached: [
              yield* outcome(pathOnDisk(`${world}/link`)),
              yield* walked(`${world}/link`),
            ],
          };
        }
      ).pipe(Effect.scoped, Effect.provide(hostWithCommands));

      expect(reached).toStrictEqual([real, real]);
    })
  );
});
