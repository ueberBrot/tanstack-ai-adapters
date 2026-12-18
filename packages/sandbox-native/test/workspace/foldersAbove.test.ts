import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import type { SandboxHandle } from "@tanstack/ai-sandbox";
import { uuidV4Unsafe } from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { createCoverageTracker, createTrace } from "vitest-spock";
import { runSpockTrace } from "vitest-spock/node";

import { linkLimit } from "../../src/workspace/disk.ts";
import { isWithin } from "../../src/workspace/paths.ts";
import { quote } from "../native.test-utils.ts";
import {
  isLinux,
  isSupported,
  native,
  nativeSandbox,
} from "../platform.test-utils.ts";
import type { NativeSandboxOptions } from "../platform.test-utils.ts";
import {
  caseSensitiveVolume,
  chainOfLinks,
  hostWithCommands,
  inSequence,
  onHost,
  rewriteRecord,
} from "../sandbox.test-utils.ts";

const repository = await onHost(
  Effect.gen(function* repositoryRoot() {
    const path = yield* Path.Path;

    return path.resolve(
      yield* path.fromFileUrl(new URL("../../../..", import.meta.url))
    );
  })
);

const mayFail = (step: string) => `${step} 2>/dev/null`;

const writeThenSay = (file: string, word: string) =>
  [mayFail(`echo x > ${quote(file)}`), `echo ${word}`].join(" && ");

const makeFolders = async (...folders: readonly string[]) => {
  await onHost(
    Effect.gen(function* makeAll() {
      const fs = yield* FileSystem.FileSystem;

      yield* Effect.forEach(
        folders,
        (folder) => fs.makeDirectory(folder, { recursive: true }),
        { discard: true }
      );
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

const inSandbox = async (options: NativeSandboxOptions, command: string) => {
  const box = await nativeSandbox(options).create({});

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
    `printf "proxy=%s " "$HTTP_PROXY"; ${mayFail("echo x > written.txt")} && printf writable || printf read-only`
  );

  return stdout;
};

describe.skipIf(!isSupported)(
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

    it("cannot point a nested filesystem.allowWrite entry elsewhere by renaming a folder above it, also for a later sandbox with both entries", async () => {
      const { target, writable } = foldersFor("nested");

      const entry = `${writable}/a/b`;

      await makeFolders(entry, target);

      const both = { filesystem: { allowWrite: [writable, entry] } };
      const writableOnly = { filesystem: { allowWrite: [writable] } };

      const swap = [
        `cd ${quote(writable)}`,
        "mv a a.old",
        "mkdir c",
        `ln -s ${quote(target)} c/b`,
        "mv c a",
      ].join("; ");

      const planted = quote(`${entry}/planted`);
      const plant = `echo x > ${planted}`;

      await inSandbox(both, swap);

      await inSandbox(both, plant);

      await inSandbox(writableOnly, swap);

      await inSandbox(both, plant);

      await expect(exists(`${target}/planted`)).resolves.toBeFalsy();
    });

    it("cannot point dir elsewhere by renaming a folder or link above it inside filesystem.allowWrite, where Linux refuses to start with such a link", async () => {
      const { target, writable } = foldersFor("dir");

      const dir = `${writable}/a/work`;

      await makeFolders(writable, `${root}/dir/real/work`, target);

      await linkTo(`${root}/dir/real`, `${writable}/a`);

      const options = { dir, filesystem: { allowWrite: [writable] } };

      const swapped = inSandbox(
        options,
        [
          `cd ${quote(writable)}`,
          "mv a a.old",
          "mkdir c",
          `ln -s ${quote(target)} c/work`,
          "ln -s c a",
        ].join("; ")
      );

      const [started] = await Promise.allSettled([swapped]);

      expect(
        started.status === "rejected" ? String(started.reason) : ""
      ).toContain(isLinux ? `through the symbolic link "${writable}/a"` : "");

      expect(started.status).toBe(isLinux ? "rejected" : "fulfilled");

      const [again] = await Promise.allSettled([
        inSandbox(options, "echo x > planted"),
      ]);

      expect(again.status).toBe(isLinux ? "rejected" : "fulfilled");

      await expect(exists(`${target}/planted`)).resolves.toBeFalsy();
    });

    it("cannot swap the folder or workspace, or widen the policy, of its own or another sandbox in a baseDir inside filesystem.allowWrite, also of another provider", async () => {
      const { target, writable } = foldersFor("base");

      const baseDir = `${writable}/boxes`;

      await makeFolders(baseDir, target);

      const others = { baseDir, removeOnDestroy: false };
      const options = { ...others, filesystem: { allowWrite: [writable] } };
      const provider = nativeSandbox(options);

      const boxes = [
        await provider.create({}),
        await provider.create({ policy: readOnlyPolicy }),
        await nativeSandbox(others).create({ policy: readOnlyPolicy }),
      ];

      await Promise.all(
        boxes.map(async (box) => {
          await box.fs.write("kept.txt", "kept");
        })
      );

      const swaps = boxes.flatMap(({ id }) => {
        const victim = quote(id);

        return [
          rewriteRecord(id),
          `mv ${victim}/workspace ${victim}/workspace.old`,
          `ln -s ${quote(target)} ${victim}/workspace`,
          `mv ${victim} ${victim}.old`,
          `mkdir ${victim}.new`,
          native.copyRecord(`${victim}.old`, `${victim}.new`),
          `ln -s ${quote(target)} ${victim}.new/workspace`,
          `mv ${victim}.new ${victim}`,
        ];
      });

      await boxes[0]?.process.exec(swaps.join("; "));

      const resumed = await Promise.all(
        boxes.map(async (box, at) => {
          await box.destroy();

          return await nativeSandbox(at === 2 ? others : options).resume({
            id: box.id,
          });
        })
      );

      try {
        await expect(
          Promise.all(
            resumed.map(async (box) =>
              box === null
                ? "not resumed"
                : `${await box.fs.read("kept.txt")} ${await access(box)}`
            )
          )
        ).resolves.toStrictEqual([
          expect.stringMatching(/^kept proxy=\S+ writable$/u),
          "kept proxy= read-only",
          "kept proxy= read-only",
        ]);
      } finally {
        await Promise.all(resumed.map(async (box) => await box?.destroy()));
      }

      await expect(exists(`${target}/written.txt`)).resolves.toBeFalsy();
    });

    it("keeps the policy of a sandbox whose folder another provider's filesystem.allowWrite names, and resumes none whose workspace, home or temp folder became a link", async () => {
      const { target, writable } = foldersFor("named-folder");

      const options = { baseDir: `${writable}/boxes`, removeOnDestroy: false };

      await makeFolders(options.baseDir, target);

      const provider = nativeSandbox(options);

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

      const later = nativeSandbox(options);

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
      const plugin = `${root}/named/code/tanstack-sandbox-plugin`;

      await makeFolders(baseDir, plugin);

      const provider = nativeSandbox({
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
            `${mayFail(rewriteRecord(other.id))} && echo record-written`,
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
  }
);

const entryCoverage = createCoverageTracker();

const linkCoverage = createCoverageTracker();

const EntryPath = Schema.Array(
  Schema.Struct({
    step: Schema.Literals([
      "folder",
      "missing folder",
      "link",
      "relative link",
    ]),
    up: Schema.Boolean,
  })
).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(6),
  Schema.makeFilter((steps) => steps.filter(({ up }) => up).length <= 3)
);

const parts = 5;

const entriesPerPart = 8;

const entryAlong = (steps: typeof EntryPath.Type) =>
  Effect.gen(function* makeWorld() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const world = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "seatbelt-entry-" })
    );

    const start = `${world}/s/t/u`;

    const targets = {
      link: `${world}/p/q/r`,
      "relative link": `${world}/v/w/x`,
    };

    yield* fs.makeDirectory(start, { recursive: true });

    yield* fs.makeDirectory(targets.link, { recursive: true });

    yield* fs.makeDirectory(targets["relative link"], { recursive: true });

    const names: string[] = [];
    const links: string[] = [];
    let here = start;

    for (const [at, { step, up }] of steps.entries()) {
      const name = `${step.at(0)}${at}`;
      const next = path.join(here, name);
      const there = yield* fs.exists(here);

      names.push(name);

      if (step === "folder" && there) {
        yield* fs.makeDirectory(next);
      }

      if ((step === "link" || step === "relative link") && there) {
        const target = targets[step];

        yield* fs.symlink(
          step === "link" ? target : path.relative(here, target) || ".",
          next
        );

        links.push(next);

        here = target;
      } else {
        here = next;
      }

      if (up) {
        names.push("..");

        here = path.dirname(here);
      }
    }

    return { entry: [start, ...names].join("/"), links, world };
  });

const leadsTo = (entry: string) =>
  ChildProcessSpawner.ChildProcessSpawner.pipe(
    Effect.flatMap((spawner) =>
      spawner.string(
        ChildProcess.make("/bin/sh", [
          "-c",
          'mkdir -p -- "$1" && cd -P -- "$1" && pwd -P',
          "sh",
          entry,
        ])
      )
    ),
    Effect.map((stdout) => stdout.trim())
  );

const refusesLinkInItself = (entry: string) =>
  Effect.promise(async () => {
    const refused = nativeSandbox({
      filesystem: { allowWrite: [entry] },
    }).create({});

    const [settled] = await Promise.allSettled([refused]);

    return (
      settled.status === "rejected" &&
      String(settled.reason).includes("through the symbolic link")
    );
  });

const grantsWhereItLeads = (steps: typeof EntryPath.Type) =>
  Effect.scoped(
    Effect.gen(function* grantOf() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { entry, links, world } = yield* entryAlong(steps);

      if (isLinux) {
        const leads = yield* leadsTo(entry);

        if (links.some((link) => isWithin(path, leads, link))) {
          return yield* refusesLinkInItself(entry);
        }
      }

      const box = yield* Effect.acquireRelease(
        Effect.promise(
          async () =>
            await nativeSandbox({
              filesystem: { allowWrite: [entry] },
            }).create({ policy: { capabilities: { network: "deny" } } })
        ),
        (made) =>
          Effect.promise(async () => {
            await made.destroy();
          })
      );

      const folder = yield* leadsTo(entry);

      const { stdout } = yield* Effect.promise(
        async () =>
          await box.process.exec(
            [
              writeThenSay(`${folder}/probe.txt`, "folder"),
              writeThenSay(`${path.dirname(folder)}/probe-above.txt`, "above"),
            ].join("; ")
          )
      );

      const isAboveOnHost = yield* fs.exists(
        `${path.dirname(folder)}/probe-above.txt`
      );

      return (
        isWithin(path, world, folder) &&
        !isAboveOnHost &&
        (isLinux ? stdout.startsWith("folder\n") : stdout === "folder\n")
      );
    })
  );

describe.skipIf(!isSupported)(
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
      const { leafActions } = entryCoverage.snapshot();

      entryCoverage.assertCoverage({
        requireActions: leafActions.filter((name) =>
          name.startsWith("Entry::")
        ),
      });

      linkCoverage.assertCoverage({
        requireActions: linkCoverage
          .snapshot()
          .leafActions.filter(
            (name) =>
              name.startsWith("DeniedPath::") ||
              (!isLinux && name.startsWith("LinkedDir::"))
          ),
      });

      await Effect.runPromise(Scope.close(volumeScope, Exit.void));

      await onHost(
        Effect.gen(function* removeRoot() {
          const fs = yield* FileSystem.FileSystem;

          yield* fs.remove(root, { force: true, recursive: true });
        })
      );
    }, 60_000);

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

    it("grants the folder that the lookup reached at create, also after a link on the entry's path points elsewhere, as spec/sandbox-native-allow-write.spock says", async () => {
      const folders = {
        f1: `${root}/relink/one/target`,
        f2: `${root}/relink/two/target`,
      };

      const via = `${root}/relink/via`;

      await makeFolders(
        `${root}/relink/one/deep`,
        folders.f1,
        `${root}/relink/two/deep`,
        folders.f2
      );

      await linkTo(`${root}/relink/one/deep`, via);

      const provider = nativeSandbox({
        filesystem: { allowWrite: [`${via}/../target`] },
      });

      const trace = createTrace({
        leads_to: "f1",
        "phase[b1]": "Absent",
        "phase[b2]": "Absent",
      });

      const boxes: SandboxHandle[] = [];

      const grantedTo = async (box: SandboxHandle) => {
        const { stdout } = await box.process.exec(
          Record.toEntries(folders)
            .map(([name, folder]) => writeThenSay(`${folder}/probe.txt`, name))
            .join("; ")
        );

        const [name, ...more] = stdout.split("\n").filter(Boolean);

        expect(more).toStrictEqual([]);

        return name === undefined ? null : { Some: name };
      };

      const create = async (name: string) => {
        trace.step("begin_create", [name], { [`phase[${name}]`]: "Creating" });

        const box = await provider.create({});

        boxes.push(box);

        trace.step("look_up", [name]);

        trace.step("create", [name], {
          [`granted[${name}]`]: await grantedTo(box),
          [`phase[${name}]`]: "Live",
        });

        return box;
      };

      try {
        const first = await create("b1");

        await linkTo(`${root}/relink/two/deep`, via);

        trace.step("relink", ["f2"], { leads_to: "f2" });

        trace.saw({ "granted[b1]": await grantedTo(first) });

        await create("b2");

        await Promise.all(
          boxes.map(async (box) => {
            await box.destroy();
          })
        );

        for (const name of ["b1", "b2"]) {
          trace.step("destroy", [name], { [`phase[${name}]`]: "Destroyed" });
        }

        const report = await runSpockTrace(
          {
            model: "allow_write",
            ndjson: trace.toNdjson(),
            spec: "spec/sandbox-native-allow-write.spock",
          },
          { rootDir: repository }
        );

        entryCoverage.record(report, trace.lines());

        expect(report.outcome).toStrictEqual({ kind: "matches" });
      } finally {
        await Promise.all(
          boxes.map(async (box) => {
            await box.destroy();
          })
        );
      }
    });

    it.skipIf(isLinux).each([
      { name: "a clean path", spelling: "area/link" },
      { name: "a / at the end", spelling: "area/link/" },
      { name: "a . in it", spelling: "area/./link" },
      { name: "a link above it", spelling: "via/link" },
      { name: "a link that leads to it", spelling: "hop" },
    ])(
      "works in the user's project after a command tried to remove the link that dir names and to point it at another one, with $name, as spec/sandbox-native-allow-write.spock says",
      async ({ spelling }) => {
        const world = `${root}/linked-${uuidV4Unsafe()}`;
        const folders = { f1: `${world}/project`, f2: `${world}/other` };
        const link = `${world}/area/link`;

        await makeFolders(...Record.values(folders), `${world}/area`);

        await linkTo(folders.f1, link);

        await linkTo(`${world}/area`, `${world}/via`);

        await linkTo(link, `${world}/hop`);

        const trace = createTrace({
          leads_to: { Some: "f1" },
          project: "f1",
        });

        const nameOf = (folder: string) =>
          Option.match(
            Record.findFirst(folders, (at) => at === folder),
            { onNone: () => null, onSome: ([name]) => ({ Some: name }) }
          );

        const linkNow = async () =>
          await onHost(
            FileSystem.FileSystem.pipe(
              Effect.flatMap((fs) => fs.readLink(link)),
              Effect.map(nameOf),
              Effect.orElseSucceed(() => null)
            )
          );

        const provider = nativeSandbox({
          dir: `${world}/${spelling}`,
          filesystem: { allowWrite: [`${world}/area`] },
        });

        const createIn = async (name: string) => {
          const box = await provider.create({});

          trace.step("create", [name], {
            [`phase[${name}]`]: "Live",
            [`works_in[${name}]`]: nameOf(box.workspaceRoot ?? ""),
          });

          return box;
        };

        const first = await createIn("b1");

        await first.process.exec(`rm ${quote(link)}`);

        trace.step("remove", ["b1"], { leads_to: await linkNow() });

        await first.process.exec(`ln -s ${quote(folders.f2)} ${quote(link)}`);

        trace.step("point_at", ["b1", "f2"], { leads_to: await linkNow() });

        await first.destroy();

        trace.step("destroy", ["b1"], { "phase[b1]": "Destroyed" });

        const second = await createIn("b2");

        await second.destroy();

        const report = await runSpockTrace(
          {
            model: "linked_dir",
            ndjson: trace.toNdjson(),
            spec: "spec/sandbox-native-allow-write.spock",
          },
          { rootDir: repository }
        );

        linkCoverage.record(report, trace.lines());

        expect(report.outcome).toStrictEqual({ kind: "matches" });
      }
    );

    it.each([
      {
        entry: "area/link/../key",
        moves: "area/link",
        name: "a link that commands may write and ..",
      },
      {
        entry: "link/../key",
        moves: "link",
        name: "a link that commands may not write and ..",
      },
      {
        entry: "chain/../key",
        moves: "chain",
        name: "more links than the provider follows and ..",
      },
      {
        entry: "named-key",
        moves: "named/sub",
        name: "a link whose target passes a folder that commands may write and ..",
      },
    ])(
      "hands out no sandbox that can read the file of a secrets.deny.files entry that leads through $name, also once a command tried to lead it elsewhere, as spec/sandbox-native-allow-write.spock says",
      async ({ entry, moves }) => {
        const world = `${root}/denied-${uuidV4Unsafe()}`;
        const folders = { f1: `${world}/named`, f2: `${world}/other` };
        const moved = `${world}/${moves}`;
        const isChain = moves === "chain";

        await makeFolders(
          `${world}/area`,
          ...Record.values(folders).map((folder) => `${folder}/sub`)
        );

        await onHost(
          Effect.gen(function* makeKeys() {
            const fs = yield* FileSystem.FileSystem;

            yield* Effect.forEach(
              Record.toEntries(folders),
              ([name, folder]) => fs.writeFileString(`${folder}/key`, name),
              { discard: true }
            );

            yield* fs.symlink(`${folders.f1}/sub/../key`, `${world}/named-key`);

            yield* fs.symlink(`${folders.f1}/sub`, `${world}/area/link`);

            yield* fs.symlink(`${folders.f1}/sub`, `${world}/link`);

            yield* chainOfLinks(`${folders.f1}/sub`, `${world}/chain`);
          })
        );

        const trace = createTrace({
          leads_to: "f1",
          named: "f1",
          loose: isLinux && moves === "area/link",
          too_long: isChain,
        });

        const provider = nativeSandbox({
          filesystem: {
            allowWrite: [`${world}/area`, ...Record.values(folders)],
          },
          secrets: { deny: { files: [`${world}/${entry}`] } },
        });

        const readKeys = Record.values(folders)
          .map((folder) => mayFail(`cat ${quote(folder)}/key`))
          .join("; ");

        const pointAtOther = [
          ["mv", moved, `${moved}.old`],
          ["ln", "-s", `${folders.f2}/sub`, moved],
        ]
          .map((words) => words.map(quote).join(" "))
          .join("; ");

        const linkNow = async () =>
          await Effect.runPromise(
            ChildProcessSpawner.ChildProcessSpawner.pipe(
              Effect.flatMap((spawner) =>
                spawner.string(
                  ChildProcess.make("/bin/cat", [`${world}/${entry}`])
                )
              ),
              Effect.provide(hostWithCommands)
            )
          );

        await inSequence(2, async (at) => {
          const name = `b${at + 1}`;

          const [made] = await Promise.allSettled([provider.create({})]);

          if (made.status === "rejected") {
            const reason = String(made.reason);

            trace.step(
              /through (?:the|more than 32) symbolic link/u.test(reason)
                ? "refuse"
                : reason,
              [name]
            );

            return;
          }

          const box = made.value;

          const { stdout } = await box.process.exec(readKeys);

          const denied = Record.keys(folders).filter(
            (folder) => !stdout.includes(folder)
          );

          trace.step("create", [name], {
            [`denies[${name}]`]:
              denied.length === 0 ? null : { Some: denied[0] },
            [`phase[${name}]`]: "Live",
          });

          await box.process.exec(pointAtOther);

          trace.step("point_at", [name, "f2"], { leads_to: await linkNow() });

          await box.destroy();

          trace.step("destroy", [name], { [`phase[${name}]`]: "Destroyed" });
        });

        const report = await runSpockTrace(
          {
            model: "denied_path",
            ndjson: trace.toNdjson(),
            spec: "spec/sandbox-native-allow-write.spock",
          },
          { rootDir: repository }
        );

        linkCoverage.record(report, trace.lines());

        expect(report.outcome).toStrictEqual({ kind: "matches" });
      }
    );

    it("denies the file that a secrets.deny.files entry leads to after the host changed a link on its path while the sandbox lives", async () => {
      const world = `${root}/host-${uuidV4Unsafe()}`;
      const config = `${world}/config`;
      const key = isLinux ? `${world}/new/key` : `${config}/key`;

      await makeFolders(`${world}/old`, `${world}/new`);

      await linkTo(`${world}/old`, config);

      const box = await nativeSandbox({
        filesystem: { allowWrite: [`${world}/old`, `${world}/new`] },
        secrets: { deny: { files: [`${config}/key`] } },
      }).create({});

      try {
        if (isLinux) {
          await linkTo(`${world}/new`, config);
        } else {
          await onHost(
            FileSystem.FileSystem.pipe(
              Effect.flatMap((fs) => fs.remove(config))
            )
          );

          await makeFolders(config);
        }

        await onHost(
          FileSystem.FileSystem.pipe(
            Effect.flatMap((fs) => fs.writeFileString(key, "secret"))
          )
        );

        const { stdout } = await box.process.exec(`cat ${quote(key)}`);

        expect(stdout).toBe("");
      } finally {
        await box.destroy();
      }
    });

    it("lets no command put a link at a missing folder that a secrets.deny.files entry enters and leaves again: macOS lets it make the folder, Linux holds the folder empty", async () => {
      const dir = `${root}/missing-${uuidV4Unsafe()}`;

      await makeFolders(dir);

      const { stdout } = await inSandbox(
        { dir, secrets: { deny: { files: [`${dir}/dist/../.env`] } } },
        `${mayFail("ln -s /tmp dist")}; [ -L dist ] && echo link; ${mayFail("mkdir dist")} && echo made; [ -d dist ] && echo folder`
      );

      expect(stdout).toBe(isLinux ? "folder\n" : "made\nfolder\n");
    });

    it("grants a folder that is listed next to a link to it, which another entry holds", async () => {
      const world = `${root}/twice-${uuidV4Unsafe()}`;

      await makeFolders(`${world}/area`, `${world}/target`);

      if (!isLinux) {
        await linkTo(`${world}/target`, `${world}/area/link`);
      }

      const { stdout } = await inSandbox(
        {
          filesystem: {
            allowWrite: [
              `${world}/area`,
              `${world}/area/link`,
              `${world}/target`,
            ],
          },
        },
        writeThenSay(`${world}/target/probe.txt`, "granted")
      );

      expect(stdout).toBe("granted\n");
    });

    const dirThroughLinks = async (links: number) => {
      const world = `${root}/chain-${uuidV4Unsafe()}`;

      await makeFolders(`${world}/project`);

      await onHost(chainOfLinks(`${world}/project`, `${world}/dir`, links));

      return `${world}/dir`;
    };

    it("works in a dir that leads through as many links as the provider follows", async () => {
      const dir = await dirThroughLinks(linkLimit);

      const { stdout } = await inSandbox({ dir }, "echo ok");

      expect(stdout).toBe("ok\n");
    });

    it("refuses a dir that leads through more links than the provider follows", async () => {
      const dir = await dirThroughLinks(linkLimit + 1);

      await expect(nativeSandbox({ dir }).create({})).rejects.toThrow(
        /leads through more than 32 symbolic links/u
      );
    });

    for (const part of Array.from({ length: parts }, (_, index) => index + 1)) {
      it.live.prop(
        `grants the folder that an entry leads to through links, .. and missing folders, and not the folder above it, and on Linux refuses an entry that leads through a link in the folder it grants, part ${part} of ${parts}`,
        [
          Schema.Array(EntryPath).check(
            Schema.isMinLength(entriesPerPart),
            Schema.isMaxLength(entriesPerPart)
          ),
        ],
        ([entries]) =>
          Effect.forEach(entries, grantsWhereItLeads, {
            concurrency: entriesPerPart,
          }).pipe(
            Effect.map((held) => held.every(Boolean)),
            Effect.provide(hostWithCommands)
          ),
        { arbitrary: { runs: 1 } }
      );
    }

    it("keeps dir read-only under a file write deny when an entry differs from it only in case, also on a case-sensitive volume, where Seatbelt still matches paths without case and Linux tells the two folders apart", async () => {
      await makeFolders(`${volume}/Work`, `${volume}/work`);

      const box = await nativeSandbox({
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

        expect(result.stdout).toBe(isLinux ? "entry-written\n" : "");
      } finally {
        await box.destroy();
      }
    });

    it("denies a filesystem.denyWrite pattern in any case on a case-sensitive volume, as Seatbelt compares paths, and only in its own case on Linux", async () => {
      const dir = `${volume}/deny-case`;

      await makeFolders(dir);

      const { stdout } = await inSandbox(
        { dir, filesystem: { denyWrite: [".envrc", "a/.VS*"] } },
        [
          writeThenSay(".ENVRC", "upper"),
          writeThenSay(".envrc", "lower"),
          `${mayFail("mkdir -p a/.vscode")} && echo folder`,
          writeThenSay("other", "other"),
        ].join("; ")
      );

      expect(stdout).toBe(isLinux ? "upper\nother\n" : "other\n");
    });
  }
);
