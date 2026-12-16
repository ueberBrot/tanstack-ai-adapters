import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import { bubblewrapSandbox } from "../../src/Bubblewrap.ts";
import { decodeOptions } from "../../src/bubblewrap/options.ts";
import * as BubblewrapPlatform from "../../src/bubblewrap/platform.ts";
import { Platform } from "../../src/sandbox/platform.ts";
import { removeRecorded } from "../../src/sandbox/record.ts";
import { startRuntime } from "../../src/sandbox/runtime.ts";
import { isLinux } from "../platform.test-utils.ts";
import { sh, visibleFolder } from "./linux.test-utils.ts";

interface Change {
  readonly infoOf?: (info: FileSystem.File.Info) => FileSystem.File.Info;
  readonly workspaceFolderOf?: (recorded: string) => string;
}

const same = <A>(value: A) => value;

const exists = async (path: string) =>
  (await sh('[ -e "$1" ] && echo yes', [path])) === "yes\n";

const destroyAfter = async (
  change: (dir: string) => Effect.Effect<Change, unknown, FileSystem.FileSystem>
) => {
  const world = await visibleFolder();

  await sh('mkdir "$1/boxes" "$1/dir"', [world]);

  const dir = `${world}/dir`;

  const options = {
    baseDir: `${world}/boxes`,
    removeOnDestroy: true,
    dir,
  };

  const box = await bubblewrapSandbox(options).create({});

  await startRuntime(BubblewrapPlatform.layer).run(
    Effect.gen(function* destroyWithOtherInfo() {
      const fs = yield* FileSystem.FileSystem;
      const { infoOf = same, workspaceFolderOf = same } = yield* change(dir);
      const { record } = yield* Platform;
      const recorded = yield* record.read(box.id);

      yield* removeRecorded(
        Result.getOrThrow(decodeOptions(options)),
        () => Effect.succeed(options.baseDir),
        recorded.pipe(
          Option.map((found) => ({
            ...found,
            workspaceFolder: workspaceFolderOf(found.workspaceFolder),
          }))
        ),
        box.id
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          lstat: (path) =>
            fs
              .lstat(path)
              .pipe(Effect.map((info) => (path === dir ? infoOf(info) : info))),
        })
      );
    })
  );

  const left = { dir: await exists(dir), sandbox: await exists(box.id) };

  await box.destroy().catch(() => null);

  return left;
};

describe.skipIf(!isLinux)("destroy() with removeOnDestroy on Linux", () => {
  it("removes the dir that the record names", async () => {
    await expect(destroyAfter(() => Effect.succeed({}))).resolves.toStrictEqual(
      { dir: false, sandbox: false }
    );
  });

  it("keeps a dir that the user removed and made again, also when the file system gives it the old inode", async () => {
    await expect(
      destroyAfter(
        Effect.fnUntraced(function* recreate(dir: string) {
          const fs = yield* FileSystem.FileSystem;
          const { ino } = yield* fs.lstat(dir);

          yield* Effect.sleep("20 millis");

          yield* fs.remove(dir, { recursive: true });

          yield* fs.makeDirectory(dir);

          return { infoOf: (info) => ({ ...info, ino }) };
        })
      )
    ).resolves.toStrictEqual({ dir: true, sandbox: false });
  });

  it("keeps dir on a file system that gives no birth time, because a new folder could look the same", async () => {
    await expect(
      destroyAfter(() =>
        Effect.succeed({
          infoOf: (info) => ({ ...info, birthtime: Option.none() }),
          workspaceFolderOf: (recorded) => recorded.replace(/:\d+$/u, ":0"),
        })
      )
    ).resolves.toStrictEqual({ dir: true, sandbox: false });
  });
});
