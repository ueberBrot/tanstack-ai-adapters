import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import type { SandboxHandle } from "@tanstack/ai-sandbox";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Scope from "effect/Scope";

import { addedWriteFolders } from "../../src/sandbox/workspace.ts";
import type { SeatbeltSandboxOptions } from "../../src/seatbelt-options.ts";
import { seatbeltSandbox } from "../../src/seatbelt.ts";
import {
  caseSensitiveVolume,
  copyRecord,
  onHost,
  quote,
  rewriteRecord,
} from "./seatbelt.test-utils.ts";

const onMacos = process.platform === "darwin";

const writeThenSay = (file: string, word: string) =>
  `echo x > ${quote(file)} 2>/dev/null && echo ${word}`;

const makeFolders = async (...folders: readonly string[]) => {
  await onHost(
    Effect.gen(function* makeAll() {
      const fs = yield* FileSystem.FileSystem;

      for (const folder of folders) {
        yield* fs.makeDirectory(folder, { recursive: true });
      }
    })
  );
};

const linkTo = async (target: string, link: string) => {
  await onHost(
    Effect.gen(function* makeLink() {
      const fs = yield* FileSystem.FileSystem;

      yield* fs.remove(link, { force: true });

      yield* fs.symlink(target, link);
    })
  );
};

const exists = async (file: string) =>
  await onHost(
    Effect.gen(function* fileExists() {
      const fs = yield* FileSystem.FileSystem;

      return yield* fs.exists(file);
    })
  );

const inSandbox = async (options: SeatbeltSandboxOptions, command: string) => {
  const box = await seatbeltSandbox(options).create({});

  try {
    return await box.process.exec(command);
  } finally {
    await box.destroy();
  }
};

const readOnlyPolicy = {
  capabilities: { fileWrite: "deny", network: "deny" },
} as const;

const access = async (box: SandboxHandle) => {
  const { stdout } = await box.process.exec(
    'printf "proxy=%s " "$HTTP_PROXY"; echo x > written.txt 2>/dev/null && printf writable || printf read-only'
  );

  return stdout;
};

describe.skipIf(!onMacos)(
  "a command that may write a folder above a protected path",
  () => {
    let root = "";

    beforeAll(async () => {
      root = await onHost(
        Effect.gen(function* makeRoot() {
          const fs = yield* FileSystem.FileSystem;

          return yield* fs.realPath(
            yield* fs.makeTempDirectory({ prefix: "seatbelt-above-" })
          );
        })
      );
    });

    afterAll(async () => {
      await onHost(
        Effect.gen(function* removeRoot() {
          const fs = yield* FileSystem.FileSystem;

          yield* fs.remove(root, { force: true, recursive: true });
        })
      );
    });

    const foldersFor = (name: string) => ({
      target: `${root}/${name}/target`,
      writable: `${root}/${name}/writable`,
    });

    it("cannot point a nested filesystem.allowWrite entry elsewhere by renaming a folder above it", async () => {
      const { target, writable } = foldersFor("nested");

      const entry = `${writable}/a/b`;

      await makeFolders(entry, target);

      const options = { filesystem: { allowWrite: [writable, entry] } };

      await inSandbox(
        options,
        [
          `cd ${quote(writable)}`,
          "mv a a.old",
          "mkdir c",
          `ln -s ${quote(target)} c/b`,
          "mv c a",
        ].join("; ")
      );

      const planted = quote(`${entry}/planted`);

      await inSandbox(options, `echo x > ${planted}`);

      await expect(exists(`${target}/planted`)).resolves.toBeFalsy();
    });

    it("cannot point dir elsewhere by renaming a folder above it inside filesystem.allowWrite", async () => {
      const { target, writable } = foldersFor("dir");

      const dir = `${writable}/a/work`;

      await makeFolders(dir, target);

      const options = { dir, filesystem: { allowWrite: [writable] } };

      await inSandbox(
        options,
        [
          `cd ${quote(writable)}`,
          "mv a a.old",
          "mkdir c",
          `ln -s ${quote(target)} c/work`,
          "ln -s c a",
        ].join("; ")
      );

      await inSandbox(options, "echo x > planted");

      await expect(exists(`${target}/planted`)).resolves.toBeFalsy();
    });

    it("cannot swap its own sandbox folder in a baseDir inside filesystem.allowWrite", async () => {
      const { target, writable } = foldersFor("base");

      const baseDir = `${writable}/boxes`;

      await makeFolders(baseDir, target);

      const options = {
        baseDir,
        filesystem: { allowWrite: [writable] },
        removeOnDestroy: false,
      };

      const box = await seatbeltSandbox(options).create({});

      const own = quote(box.id);

      try {
        await box.process.exec(
          [
            `mv ${own} ${own}.old`,
            `mkdir ${own}.new`,
            copyRecord(`${own}.old`, `${own}.new`),
            `ln -s ${quote(target)} ${own}.new/workspace`,
            `mv ${own}.new ${own}`,
          ].join("; ")
        );
      } finally {
        await box.destroy();
      }

      const resumed = await seatbeltSandbox(options).resume({ id: box.id });

      try {
        await resumed?.process.exec("echo x > planted");
      } finally {
        await resumed?.destroy();
      }

      await expect(exists(`${target}/planted`)).resolves.toBeFalsy();
    });

    it("cannot swap the folder or workspace of another sandbox in the same baseDir", async () => {
      const { target, writable } = foldersFor("other");

      const baseDir = `${writable}/boxes`;

      await makeFolders(baseDir, target);

      const options = {
        baseDir,
        filesystem: { allowWrite: [writable] },
        removeOnDestroy: false,
      };

      const provider = seatbeltSandbox(options);

      const own = await provider.create({});

      const other = await provider.create({});

      const victim = quote(other.id);

      try {
        await own.process.exec(
          [
            `mv ${victim}/workspace ${victim}/workspace.old`,
            `ln -s ${quote(target)} ${victim}/workspace`,
            `mv ${victim} ${victim}.old`,
            `mkdir ${victim}.new`,
            copyRecord(`${victim}.old`, `${victim}.new`),
            `ln -s ${quote(target)} ${victim}.new/workspace`,
            `mv ${victim}.new ${victim}`,
          ].join("; ")
        );
      } finally {
        await own.destroy();

        await other.destroy();
      }

      const resumed = await seatbeltSandbox(options).resume({ id: other.id });

      try {
        await resumed?.process.exec("echo x > planted");
      } finally {
        await resumed?.destroy();
      }

      await expect(exists(`${target}/planted`)).resolves.toBeFalsy();
    });

    it("cannot widen the policy or move the workspace of another provider's sandbox in a baseDir inside its filesystem.allowWrite", async () => {
      const { target, writable } = foldersFor("other-provider");

      const options = { baseDir: `${writable}/boxes`, removeOnDestroy: false };

      await makeFolders(options.baseDir, target);

      const victim = await seatbeltSandbox(options).create({
        policy: readOnlyPolicy,
      });

      const before = await access(victim);

      await victim.destroy();

      const id = quote(victim.id);

      await inSandbox(
        { filesystem: { allowWrite: [writable] } },
        [
          rewriteRecord(victim.id),
          `mv ${id}/workspace ${id}/workspace.old`,
          `ln -s ${quote(target)} ${id}/workspace`,
        ].join("; ")
      );

      const resumed = await seatbeltSandbox(options).resume({ id: victim.id });

      try {
        expect(resumed === null ? "not resumed" : await access(resumed)).toBe(
          before
        );
      } finally {
        await resumed?.destroy();
      }

      expect(before).toBe("proxy= read-only");

      await expect(exists(`${target}/written.txt`)).resolves.toBeFalsy();
    });

    it("keeps the policy of a sandbox whose folder another provider's filesystem.allowWrite names, and resumes none whose workspace, home or temp folder became a link", async () => {
      const { target, writable } = foldersFor("named-folder");

      const options = { baseDir: `${writable}/boxes`, removeOnDestroy: false };

      await makeFolders(options.baseDir, target);

      const provider = seatbeltSandbox(options);

      const kept = await provider.create({ policy: readOnlyPolicy });

      const linked = ["workspace", "home", "tmp"].map((folder) => ({
        folder,
        made: provider.create({ policy: readOnlyPolicy }),
      }));

      const swapped = await Promise.all(
        linked.map(async ({ folder, made }) => ({
          box: await made,
          folder,
        }))
      );

      const before = await access(kept);

      await kept.destroy();

      await Promise.all(
        swapped.map(async ({ box }) => {
          await box.destroy();
        })
      );

      await inSandbox(
        {
          filesystem: {
            allowWrite: [kept, ...swapped.map(({ box }) => box)].map(
              ({ id }) => id
            ),
          },
        },
        [
          rewriteRecord(kept.id),
          ...swapped.flatMap(({ box, folder }) => [
            rewriteRecord(box.id),
            `rm -rf ${quote(box.id)}/${folder}`,
            `ln -s ${quote(target)} ${quote(box.id)}/${folder}`,
          ]),
        ].join("; ")
      );

      const later = seatbeltSandbox(options);

      const resumed = await later.resume({ id: kept.id });

      try {
        expect(resumed === null ? "not resumed" : await access(resumed)).toBe(
          before
        );
      } finally {
        await resumed?.destroy();
      }

      await expect(
        Promise.all(
          swapped.map(async ({ box }) => await later.resume({ id: box.id }))
        )
      ).resolves.toStrictEqual([null, null, null]);

      await expect(exists(`${target}/written.txt`)).resolves.toBeFalsy();
    });

    it("writes a filesystem.allowWrite folder named like a sandbox folder, but not another sandbox's folder in baseDir", async () => {
      const { writable } = foldersFor("named");

      const baseDir = `${writable}/boxes`;
      const plugin = `${root}/named/code/tanstack-seatbelt-plugin`;

      await makeFolders(baseDir, plugin);

      const provider = seatbeltSandbox({
        baseDir,
        filesystem: { allowWrite: [writable, plugin] },
      });

      const own = await provider.create({});

      const other = await provider.create({});

      try {
        const result = await own.process.exec(
          [
            writeThenSay(`${plugin}/written.txt`, "plugin-written"),
            writeThenSay(`${other.id}/workspace/written.txt`, "other-written"),
            `${rewriteRecord(other.id)} 2>/dev/null && echo record-written`,
          ].join("; ")
        );

        expect(result.stdout).toBe("plugin-written\n");
      } finally {
        await own.destroy();

        await other.destroy();
      }
    });

    it("renames and removes node_modules in dir when filesystem.allowWrite names a folder inside it", async () => {
      const dir = `${root}/inside/work`;
      const cache = `${dir}/node_modules/.cache/tool`;

      await makeFolders(cache);

      const result = await inSandbox(
        { dir, filesystem: { allowWrite: [cache] } },
        [
          "mv node_modules modules.old",
          "mv modules.old node_modules",
          "rm -rf node_modules",
          "mkdir -p node_modules/.cache/tool",
          "echo x > node_modules/.cache/tool/written.txt",
          "echo done",
        ].join(" && ")
      );

      expect(result.stdout).toBe("done\n");

      await expect(exists(`${cache}/written.txt`)).resolves.toBeTruthy();
    });

    it("cannot point a filesystem.allowWrite entry that a link outside dir leads into dir elsewhere", async () => {
      const { target, writable } = foldersFor("through-link");

      const dir = `${writable}/work`;
      const link = `${writable}/cache-link`;

      await makeFolders(`${dir}/node_modules/.cache/tool`, `${target}/tool`);

      await onHost(
        Effect.gen(function* makeLink() {
          const fs = yield* FileSystem.FileSystem;

          yield* fs.symlink(`${dir}/node_modules/.cache`, link);
        })
      );

      const options = { dir, filesystem: { allowWrite: [`${link}/tool`] } };

      await inSandbox(
        options,
        `rm -rf node_modules/.cache && ln -s ${quote(target)} node_modules/.cache`
      );

      const planted = `${link}/tool/planted`;

      await inSandbox(options, `echo x > ${quote(planted)}`);

      await expect(exists(`${target}/tool/planted`)).resolves.toBeFalsy();
    });

    it("cannot widen the policy of a sandbox it resumes by rewriting its record", async () => {
      const { writable } = foldersFor("policy");
      const baseDir = `${writable}/boxes`;

      await makeFolders(baseDir);

      const options = {
        baseDir,
        filesystem: { allowWrite: [writable] },
        removeOnDestroy: false,
      };

      const provider = seatbeltSandbox(options);

      const own = await provider.create({ policy: readOnlyPolicy });

      const other = await provider.create({ policy: readOnlyPolicy });

      const before = [await access(own), await access(other)];

      try {
        await own.process.exec(
          [own.id, other.id].map(rewriteRecord).join("; ")
        );
      } finally {
        await own.destroy();

        await other.destroy();
      }

      const later = seatbeltSandbox(options);

      const resumed = await Promise.all(
        [own.id, other.id].map(async (id) => await later.resume({ id }))
      );

      try {
        const after = await Promise.all(
          resumed.map(async (box) =>
            box === null ? "not resumed" : await access(box)
          )
        );

        expect(after).toStrictEqual(before);

        expect(before).toStrictEqual(["proxy= read-only", "proxy= read-only"]);
      } finally {
        await Promise.all(resumed.map(async (box) => await box?.destroy()));
      }
    });
  }
);

describe.skipIf(!onMacos)(
  "the filesystem.allowWrite entries of a sandbox",
  () => {
    let root = "";
    let volume = "";

    const volumeScope = Effect.runSync(Scope.make());

    beforeAll(async () => {
      root = await onHost(
        Effect.gen(function* makeRoot() {
          const fs = yield* FileSystem.FileSystem;

          return yield* fs.realPath(
            yield* fs.makeTempDirectory({ prefix: "seatbelt-entries-" })
          );
        })
      );

      volume = await Effect.runPromise(
        caseSensitiveVolume.pipe(Scope.provide(volumeScope))
      );
    });

    afterAll(async () => {
      await Effect.runPromise(Scope.close(volumeScope, Exit.void));

      await onHost(
        Effect.gen(function* removeRoot() {
          const fs = yield* FileSystem.FileSystem;

          yield* fs.remove(root, { force: true, recursive: true });
        })
      );
    });

    it("renames node_modules in dir when an entry reaches a folder inside it through a missing folder and ..", async () => {
      const dir = `${root}/dotdot/work`;
      const outside = `${root}/dotdot/outside`;

      await makeFolders(`${dir}/node_modules/.cache`, outside);

      await linkTo(`${dir}/node_modules`, `${outside}/modules`);

      const result = await inSandbox(
        {
          dir,
          filesystem: { allowWrite: [`${outside}/missing/../modules/.cache`] },
        },
        "mv node_modules modules.old && mv modules.old node_modules && echo done"
      );

      expect(result.stdout).toBe("done\n");
    });

    it("grants the folder that it resolved, also when a link on the path changes afterwards", async () => {
      const [workspace = "", home = "", temp = "", safe = ""] = [
        "work",
        "home",
        "tmp",
        "safe",
      ].map((name) => `${root}/swap/${name}`);

      const entry = `${root}/swap/entry`;

      await makeFolders(workspace, home, temp, safe);

      await linkTo(safe, entry);

      const lookUp = async () =>
        await onHost(addedWriteFolders([entry], [workspace, home, temp]));

      const before = await lookUp();

      await linkTo(workspace, entry);

      expect([before, await lookUp()]).toStrictEqual([
        [{ resolved: safe, written: entry }],
        [],
      ]);
    });

    it("keeps dir read-only under a file write deny when an entry differs from it only in case, also on a case-sensitive volume, where Seatbelt still matches paths without case", async () => {
      await makeFolders(`${volume}/Work`, `${volume}/work`);

      const box = await seatbeltSandbox({
        dir: `${volume}/Work`,
        filesystem: { allowWrite: [`${volume}/work`] },
      }).create({ policy: { capabilities: { fileWrite: "deny" } } });

      try {
        const result = await box.process.exec(
          [
            writeThenSay(`${volume}/Work/dir.txt`, "dir-written"),
            writeThenSay(`${volume}/work/entry.txt`, "entry-written"),
          ].join("; ")
        );

        expect(result.stdout).toBe("");
      } finally {
        await box.destroy();
      }
    });

    it("denies a filesystem.denyWrite pattern in any case on a case-sensitive volume, as Seatbelt compares paths", async () => {
      const dir = `${volume}/deny-case`;

      await makeFolders(dir);

      const { stdout } = await inSandbox(
        { dir, filesystem: { denyWrite: [".envrc", "**/.VSCode"] } },
        [
          writeThenSay(".ENVRC", "upper"),
          writeThenSay(".envrc", "lower"),
          "mkdir -p a/.vscode 2>/dev/null && echo folder",
          writeThenSay("other", "other"),
        ].join("; ")
      );

      expect(stdout).toBe("other\n");
    });
  }
);
