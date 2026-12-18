import { describe, expect, it } from "@effect/vitest";
import { uuidV4Unsafe } from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import { bubblewrapSandbox } from "../../src/Bubblewrap.ts";
import { decodeOptions } from "../../src/bubblewrap/options.ts";
import * as BubblewrapPlatform from "../../src/bubblewrap/platform.ts";
import { Platform } from "../../src/platform/platform.ts";
import type { SandboxRecord } from "../../src/platform/record.ts";
import { startRuntime } from "../../src/sandbox/runtime.ts";
import { removeRecorded } from "../../src/workspace/recorded.ts";
import { state } from "../native.test-utils.ts";
import { isLinux, native } from "../platform.test-utils.ts";
import { onHost } from "../sandbox.test-utils.ts";
import { sh, visibleFolder } from "./linux.test-utils.ts";

interface Change {
  readonly infoOf?: (info: FileSystem.File.Info) => FileSystem.File.Info;
  readonly workspaceFolderOf?: (
    recorded: SandboxRecord["workspaceFolder"]
  ) => SandboxRecord["workspaceFolder"];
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

describe.skipIf(!isLinux)("the record of a sandbox on Linux", () => {
  it.each([
    { name: "the same handle", other: false },
    { name: "a new provider", other: true },
  ])(
    "goes with a later destroy() of $name when the first one removed the folder but not the record",
    async ({ other }) => {
      const baseDir = await visibleFolder();

      const box = await bubblewrapSandbox({ baseDir }).create({});

      const record = `${state}/${box.id.slice(baseDir.length + 1)}.json`;

      await sh(native.lock('"$1"'), [record]);

      try {
        await expect(box.destroy()).rejects.toThrow(record);
      } finally {
        await sh(native.unlock('"$1"'), [record]);
      }

      const before = {
        record: await exists(record),
        sandbox: await exists(box.id),
      };

      await (other
        ? bubblewrapSandbox({ baseDir }).destroy({ id: box.id })
        : box.destroy());

      expect({ after: await exists(record), before }).toStrictEqual({
        after: false,
        before: { record: true, sandbox: false },
      });
    }
  );

  it.each([
    { make: 'mkdir "$1"; echo mine > "$1/file"', other: "another folder" },
    { make: 'echo mine > "$1"', other: "a file" },
    { make: 'ln -s missing "$1"', other: "a dangling link" },
  ])(
    "stays, and so does $other that stands in the place of the sandbox's folder",
    async ({ make }) => {
      const baseDir = await visibleFolder();

      const box = await bubblewrapSandbox({ baseDir }).create({});

      await sh(`mv "$1" "$1.moved"; ${make}`, [box.id]);

      const list = 'cd "$1" && find . -path "./*.moved" -prune -o -print';

      const before = await sh(list, [baseDir]);

      await box.destroy();

      await bubblewrapSandbox({ baseDir }).destroy({ id: box.id });

      const after = await sh(list, [baseDir]);

      await sh('rm -r "$1" && mv "$1.moved" "$1"', [box.id]);

      const restored = await bubblewrapSandbox({ baseDir }).resume({
        id: box.id,
      });

      await restored?.destroy();

      expect({ after, isRestored: restored !== null }).toStrictEqual({
        after: before,
        isRestored: true,
      });
    }
  );

  it("leaves no unfinished file when it cannot be put in place", async () => {
    const name = `tanstack-sandbox-${uuidV4Unsafe()}`;
    const root = `/boxes/${name}`;
    const record = `${state}/${name}.json`;

    await sh('mkdir -p "$1/full"', [record]);

    const written = onHost(
      Platform.pipe(
        Effect.flatMap((platform) =>
          platform.record.write({
            adapter: Option.none(),
            dir: Option.none(),
            mount: "Clone",
            network: true,
            removeOnDestroy: true,
            rootFolder: { born: 3, device: 1n, inode: 2n },
            workspace: `${root}/workspace`,
            workspaceFolder: { born: 3, device: 1n, inode: 2n },
            workspaceRoot: "/workspace",
            writeWorkspace: true,
            root,
          })
        )
      )
    );

    await expect(written).rejects.toThrow(record);

    const left = await sh('ls -d "$1"*; rm -r "$1"*', [record]);

    expect(left).toBe(`${record}\n`);
  });
});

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
          workspaceFolderOf: (recorded) => ({ ...recorded, born: 0 }),
        })
      )
    ).resolves.toStrictEqual({ dir: true, sandbox: false });
  });
});
