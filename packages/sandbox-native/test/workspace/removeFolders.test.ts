import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { pipe } from "effect/Function";

import { isSupported, nativeSandbox } from "../platform.test-utils.ts";
import { onHost } from "../sandbox.test-utils.ts";
import {
  createWorld,
  rejection,
  runInBox,
  sh,
} from "../sandbox/copies/copies.test-utils.ts";

const lockBelow = (levels: number) =>
  `perl -e 'my $name = "d" x 200; for (1..${levels}) { mkdir $name or die $!; chdir $name or die $!; } mkdir "locked" or die $!; mkdir "locked/in" or die $!; chmod 0, "locked" or die $!;'`;

const lockedFolders = [
  { folder: "dir", lock: ": > file; chmod 555 .", withDir: true },
  { folder: "dir", lock: ": > file; chmod 000 .", withDir: true },
  { folder: "the home folder", lock: 'chmod 555 "$HOME"', withDir: false },
  { folder: "the temp folder", lock: 'chmod 000 "$TMPDIR"', withDir: false },
];

describe.skipIf(!isSupported)("destroy()", () => {
  it.live.each([
    { levels: 1, where: "in the workspace" },
    {
      levels: 24,
      where: "below more folders than the system takes in one path",
    },
  ])(
    "removes the folders of a sandbox with a folder without rights $where",
    Effect.fnUntraced(function* removesLockedFolder({ levels }) {
      const { exitCode, id } = yield* Effect.promise(async () => {
        const box = await nativeSandbox({}).create({});

        const made = await box.process.exec(lockBelow(levels));

        await box.destroy();

        return { exitCode: made.exitCode, id: box.id };
      });

      const isLeft = yield* onHost(
        FileSystem.FileSystem.use((fs) => fs.exists(id))
      );

      expect({ exitCode, isLeft }).toStrictEqual({
        exitCode: 0,
        isLeft: false,
      });
    })
  );

  it.live.each(lockedFolders)(
    "removes $folder itself after a command ran $lock",
    Effect.fnUntraced(function* removesLockedStart({ lock, withDir }) {
      const { base, dir } = yield* createWorld;

      const box = yield* Effect.promise(
        async () =>
          await nativeSandbox({
            baseDir: base,
            removeOnDestroy: withDir,
            ...(withDir && { dir }),
          }).create({})
      );

      yield* runInBox(box, lock);

      const outcome = yield* rejection(async () => {
        await box.destroy();
      });

      const left = yield* onHost(
        Effect.gen(function* listLeft() {
          const fs = yield* FileSystem.FileSystem;

          const paths = withDir
            ? [dir, box.id]
            : [`${box.id}/home`, `${box.id}/tmp`];

          return yield* pipe(
            paths,
            Effect.filter((path) => fs.exists(path))
          );
        })
      );

      expect({ left, outcome }).toStrictEqual({
        left: [],
        outcome: "resolved",
      });
    })
  );

  it.live(
    "removes a dir that is a link, and leaves the rights of the folder that it leads to",
    Effect.fnUntraced(function* keepsRightsBehindLink() {
      const { base, dir, root } = yield* createWorld;
      const link = `${root}/link`;

      yield* sh('ln -s "$1" "$2"', [dir, link]);

      const box = yield* Effect.promise(
        async () =>
          await nativeSandbox({
            baseDir: base,
            dir: link,
            removeOnDestroy: true,
          }).create({})
      );

      yield* runInBox(box, "chmod 555 .");

      yield* Effect.promise(async () => {
        await box.destroy();
      });

      expect(
        yield* sh('ls -ld "$1" | cut -c 1-10; [ -L "$2" ] || echo removed', [
          dir,
          link,
        ])
      ).toBe("dr-xr-xr-x\nremoved\n");
    })
  );
});
