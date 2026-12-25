import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";

import { bubblewrapSandbox } from "../../src/Bubblewrap.ts";
import { decodeOptions } from "../../src/bubblewrap/options.ts";
import * as BubblewrapPlatform from "../../src/bubblewrap/platform.ts";
import { Platform } from "../../src/platform/platform.ts";
import type { SandboxRecord } from "../../src/platform/record.ts";
import { startRuntime } from "../../src/sandbox/runtime.ts";
import { removeRecorded } from "../../src/workspace/recorded.ts";
import { quote, state } from "../native.test-utils.ts";
import { isLinux, native } from "../platform.test-utils.ts";
import {
  recordOf,
  rewriteRecord,
  writeRecordOf,
} from "../sandbox.test-utils.ts";
import { sandboxOf, sh, visibleFolder } from "./linux.test-utils.ts";

interface Change {
  readonly infoOf?: (info: FileSystem.File.Info) => FileSystem.File.Info;
  readonly workspaceFolderOf?: (
    recorded: SandboxRecord["workspaceFolder"]
  ) => SandboxRecord["workspaceFolder"];
}

const same = <A>(value: A) => value;

const exists = Effect.fnUntraced(function* exists(path: string) {
  return (yield* sh('[ -e "$1" ] && echo yes', [path])) === "yes\n";
});

const destroyAfter = Effect.fnUntraced(function* destroyAfter(
  change: (dir: string) => Effect.Effect<Change, unknown, FileSystem.FileSystem>
) {
  const world = yield* visibleFolder;

  yield* sh('mkdir "$1/boxes" "$1/dir"', [world]);

  const dir = `${world}/dir`;

  const options = {
    baseDir: `${world}/boxes`,
    removeOnDestroy: true,
    dir,
  };

  const box = yield* Effect.promise(
    async () => await bubblewrapSandbox(options).create({})
  );

  const destroyWithOtherInfo = Effect.gen(function* destroyWithOtherInfo() {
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
  });

  yield* Effect.promise(async () => {
    await startRuntime(BubblewrapPlatform.layer).run(destroyWithOtherInfo);
  });

  const left = { dir: yield* exists(dir), sandbox: yield* exists(box.id) };

  yield* Effect.promise(async () => {
    await box.destroy().catch(() => null);
  });

  return left;
});

describe.skipIf(!isLinux)("the record of a sandbox on Linux", () => {
  it.live.each([
    { name: "the same handle", other: false },
    { name: "a new provider", other: true },
  ])(
    "goes with a later destroy() of $name when the first one removed the folder but not the record",
    Effect.fnUntraced(function* goesWithALater({ other }) {
      const baseDir = yield* visibleFolder;

      const box = yield* Effect.promise(
        async () => await bubblewrapSandbox({ baseDir }).create({})
      );

      const record = `${state}/${box.id.slice(baseDir.length + 1)}.json`;

      yield* sh(native.lock('"$1"'), [record]);

      yield* Effect.promise(async () => {
        await expect(box.destroy()).rejects.toThrow(record);
      }).pipe(
        Effect.ensuring(sh(native.unlock('"$1"'), [record]).pipe(Effect.orDie))
      );

      const before = {
        record: yield* exists(record),
        sandbox: yield* exists(box.id),
      };

      yield* Effect.promise(async () => {
        await (other
          ? bubblewrapSandbox({ baseDir }).destroy({ id: box.id })
          : box.destroy());
      });

      expect({ after: yield* exists(record), before }).toStrictEqual({
        after: false,
        before: { record: true, sandbox: false },
      });
    })
  );

  it.live.each([
    { make: 'mkdir "$1"; echo mine > "$1/file"', other: "another folder" },
    { make: 'echo mine > "$1"', other: "a file" },
    { make: 'ln -s missing "$1"', other: "a dangling link" },
  ])(
    "stays, and so does $other that stands in the place of the sandbox's folder",
    Effect.fnUntraced(function* staysAndSoDoes({ make }) {
      const baseDir = yield* visibleFolder;

      const box = yield* Effect.promise(
        async () => await bubblewrapSandbox({ baseDir }).create({})
      );

      yield* sh(`mv "$1" "$1.moved"; ${make}`, [box.id]);

      const list = 'cd "$1" && find . -path "./*.moved" -prune -o -print';

      const before = yield* sh(list, [baseDir]);

      yield* Effect.promise(async () => {
        await box.destroy();
      });

      yield* Effect.promise(async () => {
        await bubblewrapSandbox({ baseDir }).destroy({ id: box.id });
      });

      const after = yield* sh(list, [baseDir]);

      yield* sh('rm -r "$1" && mv "$1.moved" "$1"', [box.id]);

      const restored = yield* Effect.promise(
        async () =>
          await bubblewrapSandbox({ baseDir }).resume({
            id: box.id,
          })
      );

      yield* Effect.promise(async () => {
        await restored?.destroy();
      });

      expect({ after, isRestored: restored !== null }).toStrictEqual({
        after: before,
        isRestored: true,
      });
    })
  );

  it.live(
    "is neither read nor changed by a command that may write the folder above it",
    Effect.fnUntraced(function* isNeitherReadNor() {
      const box = yield* sandboxOf({
        filesystem: { allowWrite: [state.slice(0, state.lastIndexOf("/"))] },
      });

      const before = yield* recordOf(box.id);

      const { stdout } = yield* Effect.promise(
        async () =>
          await box.process.exec(
            `${native.readRecord(quote(box.id))}; ${rewriteRecord(box.id)}; echo tried`
          )
      );

      expect(stdout).toBe("tried\n");

      expect(yield* recordOf(box.id)).toBe(before);
    })
  );

  it.live(
    "is a file that only the user may read, in a folder that only the user may open",
    Effect.fnUntraced(function* isAFileThat() {
      const home = yield* visibleFolder;

      yield* writeRecordOf("/boxes/tanstack-sandbox-Ab12Cd").pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env: { XDG_STATE_HOME: home } })
        )
      );

      expect(yield* sh('cd "$1" && stat -c %a ./* ./*/*.json', [home])).toBe(
        "700\n600\n"
      );
    })
  );

  it.live(
    "leaves no unfinished file when it cannot be put in place",
    Effect.fnUntraced(function* leavesNoUnfinishedFile() {
      const home = yield* visibleFolder;
      const name = "tanstack-sandbox-Ab12Cd";
      const record = `${home}/tanstack-ai-sandbox-native/${name}.json`;

      yield* sh('mkdir -p "$1/full"', [record]);

      const exit = yield* writeRecordOf(`/boxes/${name}`).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env: { XDG_STATE_HOME: home } })
        ),
        Effect.exit
      );

      const failure = Exit.isFailure(exit)
        ? Cause.squash(exit.cause)
        : undefined;

      expect(
        Predicate.hasProperty(failure, "message") ? String(failure.message) : ""
      ).toContain(record);

      const left = yield* sh('ls -d "$1"*', [record]);

      expect(left).toBe(`${record}\n`);
    })
  );
});

describe.skipIf(!isLinux)("destroy() with removeOnDestroy on Linux", () => {
  it.live(
    "removes the dir that the record names",
    Effect.fnUntraced(function* removesTheDirThat() {
      expect(yield* destroyAfter(() => Effect.succeed({}))).toStrictEqual({
        dir: false,
        sandbox: false,
      });
    })
  );

  it.live(
    "keeps a dir that the user removed and made again, also when the file system gives it the old inode",
    Effect.fnUntraced(function* keepsADirThat() {
      expect(
        yield* destroyAfter(
          Effect.fnUntraced(function* recreate(dir: string) {
            const fs = yield* FileSystem.FileSystem;
            const { ino } = yield* fs.lstat(dir);

            yield* Effect.sleep("20 millis");

            yield* fs.remove(dir, { recursive: true });

            yield* fs.makeDirectory(dir);

            return { infoOf: (info) => ({ ...info, ino }) };
          })
        )
      ).toStrictEqual({ dir: true, sandbox: false });
    })
  );

  it.live(
    "keeps dir on a file system that gives no birth time, because a new folder could look the same",
    Effect.fnUntraced(function* keepsDirOnA() {
      expect(
        yield* destroyAfter(() =>
          Effect.succeed({
            infoOf: (info) => ({ ...info, birthtime: Option.none() }),
            workspaceFolderOf: (recorded) => ({ ...recorded, born: 0 }),
          })
        )
      ).toStrictEqual({ dir: true, sandbox: false });
    })
  );
});
