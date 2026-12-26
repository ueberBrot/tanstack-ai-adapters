import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { pipe } from "effect/Function";

import { isLinux, isSupported, nativeSandbox } from "../platform.test-utils.ts";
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

const denyDelete = '"everyone deny delete"';

const denyAll =
  '"everyone deny list,search,readattr,readsecurity,writesecurity,add_file,delete,delete_child"';

const locksOfMacos = [
  {
    lock: ': > file; chmod +a "everyone deny delete,readsecurity" file',
    name: "denied the deletion of a file and every look at that rule",
  },
  {
    lock: `: > file; chmod +a ${denyAll} file`,
    name: "denied every use of a file in an open folder",
  },
  {
    lock: `: > file; ln -s missing link; chmod +a ${denyDelete} file; chmod -h +a ${denyDelete} link`,
    name: "denied the deletion of a file and of a link",
  },
  {
    lock: 'ln -s missing link; chmod -h +a "everyone deny delete,read" link',
    name: "denied the deletion of a link and every read of it",
  },
  {
    lock: `mkdir -p out/in; : > out/in/.file; : > file; chmod +a ${denyAll} out/in/.file; chmod 000 out/in file; chmod +a ${denyAll} out/in file; chmod 000 out; chmod +a ${denyAll} out`,
    name: "denied every use of a folder, a folder in it and a file in each",
  },
  {
    lock: 'mkdir out; : > out/file; chmod +a "everyone deny readsecurity" out',
    name: "denied every look at the rules of a folder",
  },
  {
    lock: 'mkdir out; : > out/file; chmod +a "everyone deny readattr" out',
    name: "denied every look at the attributes of a folder",
  },
  {
    lock: `: > file; chmod +a ${denyAll.replace("readattr,readsecurity,", "")} . "$HOME" "$TMPDIR"`,
    name: "denied the use of the workspace, the home and the temp folder",
  },
  {
    lock: `for at in "$(printf '.\\nx')" "$(printf '..\\nx')"; do at=\${at%x}; : > "$at"; chmod +a ${denyDelete} "$at"; done`,
    name: "denied the deletion of files whose names are dots and a line break",
  },
  {
    lock: "mkdir -p out/in; : > out/in/file; ln -s missing link; chflags -h uchg link; chflags uchg out/in/file out/in; chflags uappnd out .",
    name: "set the immutable and the append-only flag",
  },
  {
    lock: `mkdir out; : > out/file; chmod +a ${denyDelete} out/file out; chmod 000 out/file; chflags uchg out/file; chflags uappnd out`,
    name: "set a flag on what an access control list and a mode already closed",
  },
  {
    lock: `perl -e 'my $name = "d" x 200; for (1..24) { mkdir $name or die $!; chdir $name or die $!; } mkdir "in" or die $!; open(F, ">in/file") or die $!; system("chmod", "+a", "everyone deny delete", "in/file", "in") and die; system("chflags", "uchg", "in/file") and die;'`,
    name: "locked a file below more folders than the system takes in one path",
  },
];

const unlockAll = (root: string) =>
  sh(
    `for run in 1 2 3 4; do chmod -R u+rwx "$1"; rm -rf "$1"; [ -e "$1" ] || break; find "$1" -exec chflags -h nouchg,nouappnd {} ';' -exec chmod -hN {} ';' -type d -exec sh -c 'for at in "$1"/* "$1"/.[!.]*; do chmod -hN "$at" || chmod -N "$at"; done' sh {} ';'; done`,
    [root]
  ).pipe(Effect.orDie);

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

  it.live.each([
    { dirBelow: "new\nline/dir", name: "above dir", withBase: false },
    { dirBelow: "dir\n", name: "at the end of dir", withBase: false },
    { dirBelow: "plain", name: "in baseDir", withBase: true },
  ])(
    "removes everything when the path has a line break $name",
    Effect.fnUntraced(function* removesLineBreak({ dirBelow, withBase }) {
      const { base, root } = yield* createWorld;
      const dir = `${root}/${dirBelow}`;
      const baseDir = withBase ? `${base}/new\nline` : base;

      yield* sh('mkdir -p "$1" "$2"', [dir, baseDir]);

      const outcome = yield* rejection(async () => {
        const box = await nativeSandbox({
          baseDir,
          dir,
          removeOnDestroy: true,
        }).create({});

        await box.destroy();
      });

      expect({
        left: yield* sh('ls -A "$1"; [ ! -d "$2" ] || echo dir', [
          baseDir,
          dir,
        ]),
        outcome,
      }).toStrictEqual({ left: "", outcome: "resolved" });
    })
  );

  it.live(
    "removes its own folders when a file took the place of the folder above dir",
    Effect.fnUntraced(function* removesWithoutDir() {
      const { base, root } = yield* createWorld;
      const dir = `${root}/above/dir`;

      yield* sh('mkdir -p "$1"', [dir]);

      const box = yield* Effect.promise(
        async () =>
          await nativeSandbox({
            dir,
            baseDir: base,
            removeOnDestroy: true,
          }).create({})
      );

      yield* sh('mv "$1/above" "$1/moved" && : > "$1/above"', [root]);

      const outcome = yield* rejection(async () => {
        await box.destroy();
      });

      expect({
        left: yield* sh('ls -A "$1/boxes" "$1/moved"', [root]),
        outcome,
      }).toStrictEqual({
        left: `${root}/boxes:\n\n${root}/moved:\ndir\n`,
        outcome: "resolved",
      });
    })
  );

  it.live(
    "rejects and says what to do when the folder above dir is closed, and removes dir once it is open",
    Effect.fnUntraced(function* rejectsClosedAbove() {
      const { base, root } = yield* createWorld;
      const above = `${root}/above`;
      const dir = `${above}/dir`;

      yield* sh('mkdir -p "$1"', [dir]);

      const box = yield* Effect.promise(
        async () =>
          await nativeSandbox({
            dir,
            baseDir: base,
            removeOnDestroy: true,
          }).create({})
      );

      yield* sh('chmod 000 "$1"', [above]);

      const first = yield* rejection(async () => {
        await box.destroy();
      });

      yield* sh('chmod 700 "$1"', [above]);

      const second = yield* rejection(async () => {
        await box.destroy();
      });

      expect(first).toContain(`cannot remove "${dir}": your user may not look`);

      expect({
        left: yield* sh('ls -A "$1"', [above]),
        second,
      }).toStrictEqual({ left: "", second: "resolved" });
    })
  );

  it.live.each([
    { name: "keeps dir", options: { removeOnDestroy: false } },
    { name: "has another dir", options: { removeOnDestroy: true } },
  ])(
    "removes its own folders for a provider that $name, also when the folder above the recorded dir is closed",
    Effect.fnUntraced(function* removesForOther({ options }) {
      const { base, dir: other, root } = yield* createWorld;
      const above = `${root}/above`;
      const dir = options.removeOnDestroy ? other : `${above}/dir`;

      yield* sh('mkdir -p "$1/dir"', [above]);

      const id = yield* Effect.promise(async () => {
        const box = await nativeSandbox({
          baseDir: base,
          dir: `${above}/dir`,
          removeOnDestroy: true,
        }).create({});

        return box.id;
      });

      yield* sh('chmod 000 "$1"', [above]);

      const outcome = yield* rejection(async () => {
        await nativeSandbox({ ...options, baseDir: base, dir }).destroy({ id });
      });

      expect({
        left: yield* sh('ls -A "$1"; chmod 700 "$2" && ls "$2"', [base, above]),
        outcome,
      }).toStrictEqual({ left: "dir\n", outcome: "resolved" });
    })
  );

  it.live(
    "rejects when dir is a link to a folder that it cannot look at, and removes the link once it can",
    Effect.fnUntraced(function* rejectsUnseenTarget() {
      const { base, root } = yield* createWorld;
      const above = `${root}/above`;
      const link = `${root}/link`;

      yield* sh('mkdir -p "$1/dir" && ln -s "$1/dir" "$2"', [above, link]);

      const box = yield* Effect.promise(
        async () =>
          await nativeSandbox({
            baseDir: base,
            dir: link,
            removeOnDestroy: true,
          }).create({})
      );

      yield* sh('chmod 000 "$1"', [above]);

      const first = yield* rejection(async () => {
        await box.destroy();
      });

      yield* sh('chmod 700 "$1"', [above]);

      const second = yield* rejection(async () => {
        await box.destroy();
      });

      expect(first).toContain("your user may not look at it");

      expect({
        left: yield* sh('ls "$1" "$2"', [root, above]),
        second,
      }).toStrictEqual({
        left: `${root}:\nabove\nboxes\ndir\n\n${above}:\ndir\n`,
        second: "resolved",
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

describe.skipIf(!isSupported || isLinux)("destroy() on macOS", () => {
  it.live.each(locksOfMacos)(
    "removes the folders of a sandbox after a command $name",
    Effect.fnUntraced(function* removesLocked({ lock }) {
      const { base, root } = yield* createWorld;

      yield* Effect.addFinalizer(() => unlockAll(root));

      const box = yield* Effect.promise(
        async () => await nativeSandbox({ baseDir: base }).create({})
      );

      yield* runInBox(box, lock);

      const outcome = yield* rejection(async () => {
        await box.destroy();
      });

      expect({
        left: yield* sh('ls -A "$1"', [base]),
        outcome,
      }).toStrictEqual({ left: "", outcome: "resolved" });
    })
  );

  it.live(
    "rejects and names dir when a command denied everyone every look at it, and removes it once that is undone",
    Effect.fnUntraced(function* rejectsUnseen() {
      const { base, dir, root } = yield* createWorld;

      yield* Effect.addFinalizer(() => unlockAll(root));

      const box = yield* Effect.promise(
        async () =>
          await nativeSandbox({
            dir,
            baseDir: base,
            removeOnDestroy: true,
          }).create({})
      );

      yield* runInBox(box, ': > file; chmod +a "everyone deny readattr" .');

      const first = yield* rejection(async () => {
        await box.destroy();
      });

      const kept = yield* sh('chmod -N "$1" && ls "$1"', [dir]);

      const second = yield* rejection(async () => {
        await box.destroy();
      });

      expect(first).toContain(`cannot remove "${dir}": your user may not look`);

      expect({
        kept,
        second,
        left: yield* sh('ls "$1"; ls "$1/boxes"', [root]),
      }).toStrictEqual({
        kept: "file\n",
        left: "boxes\n",
        second: "resolved",
      });
    })
  );

  it.live.each(["HOME", "TMPDIR"])(
    "removes $%s of a sandbox that keeps its workspace after a command denied everyone every look at it",
    Effect.fnUntraced(function* removesUnseen(name) {
      const { base, root } = yield* createWorld;

      yield* Effect.addFinalizer(() => unlockAll(root));

      const box = yield* Effect.promise(
        async () =>
          await nativeSandbox({
            baseDir: base,
            removeOnDestroy: false,
          }).create({})
      );

      yield* runInBox(box, `chmod +a "everyone deny readattr" "$${name}"`);

      const outcome = yield* rejection(async () => {
        await box.destroy();
      });

      expect({
        left: yield* sh('ls "$1"', [box.id]),
        outcome,
      }).toStrictEqual({ left: "workspace\n", outcome: "resolved" });
    })
  );

  it.live(
    "keeps a file that no one may look at, and its access control list, when it has a second name outside",
    Effect.fnUntraced(function* keepsTwinOutside() {
      const { base, dir, root } = yield* createWorld;

      yield* Effect.addFinalizer(() => unlockAll(root));

      yield* sh(
        'cd "$1" && : > twin && ln twin dir/file && chmod +a "everyone deny delete,readsecurity" twin',
        [root]
      );

      const box = yield* Effect.promise(
        async () =>
          await nativeSandbox({
            dir,
            baseDir: base,
            removeOnDestroy: true,
          }).create({})
      );

      const outcome = yield* rejection(async () => {
        await box.destroy();
      });

      expect(outcome).toContain(`cannot remove "${dir}"`);

      expect(yield* sh('[ -e "$1/twin" ] || echo locked', [root])).toBe(
        "locked\n"
      );
    })
  );

  it.live(
    "leaves the access control list of a folder outside when a link that no one may look at leads there",
    Effect.fnUntraced(function* leavesListOutside() {
      const { base, dir, root } = yield* createWorld;

      yield* Effect.addFinalizer(() => unlockAll(root));

      yield* sh(
        `cd "$1" && mkdir out && ln -s "$1/out" dir/link && mkdir dir/folder && chmod +a ${denyAll} out dir/folder && chmod -h +a ${denyAll} dir/link`,
        [root]
      );

      const box = yield* Effect.promise(
        async () =>
          await nativeSandbox({
            dir,
            baseDir: base,
            removeOnDestroy: true,
          }).create({})
      );

      const outcome = yield* rejection(async () => {
        await box.destroy();
      });

      expect({
        outcome,
        outside: yield* sh('[ -e "$1/out" ] || echo locked', [root]),
      }).toStrictEqual({ outcome: "resolved", outside: "locked\n" });
    })
  );

  it.live(
    "removes dir after a command denied the deletion of a file there, and leaves a file outside with its lock and its access control list",
    Effect.fnUntraced(function* leavesFilesOutside() {
      const { base, dir, root } = yield* createWorld;

      yield* Effect.addFinalizer(() => unlockAll(root));

      yield* sh(
        `cd "$1" && mkdir out && : > out/file && : > out/plain && chmod +a ${denyDelete} out/file out && chflags uchg out/file && ln out/plain dir/plain && ln -s "$1/out" dir/folder && ln -s "$1/out/file" dir/link`,
        [root]
      );

      const seen = sh('cd "$1" && ls -lOed out out/file && ls out', [root]);
      const before = yield* seen;

      const box = yield* Effect.promise(
        async () =>
          await nativeSandbox({
            dir,
            baseDir: base,
            removeOnDestroy: true,
          }).create({})
      );

      yield* runInBox(
        box,
        `: > file; chmod +a ${denyDelete} file; chmod -h +a ${denyDelete} folder link`
      );

      const outcome = yield* rejection(async () => {
        await box.destroy();
      });

      expect({
        outcome,
        left: yield* sh('ls "$1"', [root]),
        outside: yield* seen,
      }).toStrictEqual({
        left: "boxes\nout\n",
        outcome: "resolved",
        outside: before,
      });
    })
  );
});
