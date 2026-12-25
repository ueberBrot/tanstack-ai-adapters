import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import type { SandboxHandle } from "@tanstack/ai-sandbox";
import { uuidV4Unsafe } from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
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
  destroyAll,
  destroyWhenScopeCloses,
  hostWithCommands,
  onHost,
  rewriteRecord,
} from "../sandbox.test-utils.ts";
import { mayFail } from "../shell.test-utils.ts";

const repository = onHost(
  Effect.gen(function* repositoryRoot() {
    const path = yield* Path.Path;

    return path.resolve(
      yield* path.fromFileUrl(new URL("../../../..", import.meta.url))
    );
  })
);

const writeThenSay = (file: string, word: string) =>
  [mayFail(`echo x > ${quote(file)}`), `echo ${word}`].join(" && ");

const createFolders = Effect.fnUntraced(function* createFolders(
  ...folders: readonly string[]
) {
  yield* onHost(
    Effect.gen(function* makeAll() {
      const fs = yield* FileSystem.FileSystem;

      yield* Effect.forEach(
        folders,
        (folder) => fs.makeDirectory(folder, { recursive: true }),
        { discard: true }
      );
    })
  );
});

const linkTo = Effect.fnUntraced(function* linkTo(
  target: string,
  link: string
) {
  yield* onHost(
    Effect.gen(function* makeLink() {
      const fs = yield* FileSystem.FileSystem;

      yield* fs.remove(link, { force: true });

      yield* fs.symlink(target, link);
    })
  );
});

const exists = Effect.fnUntraced(function* exists(file: string) {
  return yield* onHost(
    Effect.gen(function* fileExists() {
      const fs = yield* FileSystem.FileSystem;

      return yield* fs.exists(file);
    })
  );
});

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

    beforeAll(() =>
      Effect.gen(function* setUp() {
        root = yield* onHost(
          Effect.gen(function* makeRoot() {
            const fs = yield* FileSystem.FileSystem;

            return yield* fs.realPath(
              yield* fs.makeTempDirectory({ prefix: "seatbelt-above-" })
            );
          })
        );

        yield* Effect.addFinalizer(() =>
          onHost(
            Effect.gen(function* removeRoot() {
              const fs = yield* FileSystem.FileSystem;

              yield* fs.remove(root, { force: true, recursive: true });
            })
          ).pipe(Effect.orDie)
        );
      })
    );

    const foldersFor = (name: string) => ({
      target: `${root}/${name}/target`,
      writable: `${root}/${name}/writable`,
    });

    it.live.each([
      { name: "spelled as on disk", spelled: "nested-stra\u00DFe" },
      {
        name: "in a spelling that only macOS takes as the same",
        spelled: "nested-strasse",
      },
    ])(
      "cannot point a nested filesystem.allowWrite entry, $name, elsewhere by renaming a folder above it, also for a later sandbox with both entries",
      Effect.fnUntraced(function* cannotPointANested({ spelled }) {
        const { target, writable } = foldersFor("nested-stra\u00DFe");

        const entry = `${foldersFor(spelled).writable}/a/b`;

        yield* createFolders(entry, target);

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

        yield* Effect.promise(async () => {
          await inSandbox(both, swap);
        });

        yield* Effect.promise(async () => {
          await inSandbox(both, plant);
        });

        yield* Effect.promise(async () => {
          await inSandbox(writableOnly, swap);
        });

        yield* Effect.promise(async () => {
          await inSandbox(both, plant);
        });

        expect(yield* exists(`${target}/planted`)).toBeFalsy();
      })
    );

    it.live(
      "cannot point dir elsewhere by renaming a folder or link above it inside filesystem.allowWrite, where Linux refuses to start with such a link",
      Effect.fnUntraced(function* cannotPointDirElsewhere() {
        const { target, writable } = foldersFor("dir");

        const dir = `${writable}/a/work`;

        yield* createFolders(writable, `${root}/dir/real/work`, target);

        yield* linkTo(`${root}/dir/real`, `${writable}/a`);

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

        const [started] = yield* Effect.promise(
          async () => await Promise.allSettled([swapped])
        );

        expect(
          started.status === "rejected" ? String(started.reason) : ""
        ).toContain(isLinux ? `through the symbolic link "${writable}/a"` : "");

        expect(started.status).toBe(isLinux ? "rejected" : "fulfilled");

        const [again] = yield* Effect.promise(
          async () =>
            await Promise.allSettled([inSandbox(options, "echo x > planted")])
        );

        expect(again.status).toBe(isLinux ? "rejected" : "fulfilled");

        expect(yield* exists(`${target}/planted`)).toBeFalsy();
      })
    );

    it.live(
      "cannot swap the folder or workspace, or widen the policy, of its own or another sandbox in a baseDir inside filesystem.allowWrite, also of another provider",
      Effect.fnUntraced(function* cannotSwapTheFolder() {
        const { target, writable } = foldersFor("base");

        const baseDir = `${writable}/boxes`;

        yield* createFolders(baseDir, target);

        const others = { baseDir, removeOnDestroy: false };
        const options = { ...others, filesystem: { allowWrite: [writable] } };
        const provider = nativeSandbox(options);

        const boxes = [
          yield* Effect.promise(async () => await provider.create({})),
          yield* Effect.promise(
            async () => await provider.create({ policy: readOnlyPolicy })
          ),
          yield* Effect.promise(
            async () =>
              await nativeSandbox(others).create({ policy: readOnlyPolicy })
          ),
        ];

        yield* Effect.promise(async () => {
          await Promise.all(
            boxes.map(async (box) => {
              await box.fs.write("kept.txt", "kept");
            })
          );
        });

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

        yield* Effect.promise(async () => {
          await boxes[0]?.process.exec(swaps.join("; "));
        });

        const resumed = yield* Effect.acquireRelease(
          Effect.promise(
            async () =>
              await Promise.all(
                boxes.map(async (box, at) => {
                  await box.destroy();

                  return await nativeSandbox(
                    at === 2 ? others : options
                  ).resume({
                    id: box.id,
                  });
                })
              )
          ),
          destroyAll
        );

        expect(
          yield* Effect.promise(
            async () =>
              await Promise.all(
                resumed.map(async (box) =>
                  box === null
                    ? "not resumed"
                    : `${await box.fs.read("kept.txt")} ${await access(box)}`
                )
              )
          )
        ).toStrictEqual([
          expect.stringMatching(/^kept proxy=\S+ writable$/u),
          "kept proxy= read-only",
          "kept proxy= read-only",
        ]);

        expect(yield* exists(`${target}/written.txt`)).toBeFalsy();
      })
    );

    it.live(
      "keeps the policy of a sandbox whose folder another provider's filesystem.allowWrite names, and resumes none whose workspace, home or temp folder became a link",
      Effect.fnUntraced(function* keepsThePolicyOf() {
        const { target, writable } = foldersFor("named-folder");

        const options = {
          baseDir: `${writable}/boxes`,
          removeOnDestroy: false,
        };

        yield* createFolders(options.baseDir, target);

        const provider = nativeSandbox(options);

        const kept = yield* Effect.promise(
          async () => await provider.create({ policy: readOnlyPolicy })
        );

        const linked = ["workspace", "home", "tmp"].map((folder) => ({
          folder,
          made: provider.create({ policy: readOnlyPolicy }),
        }));

        const swapped = yield* Effect.promise(
          async () =>
            await Promise.all(
              linked.map(async ({ folder, made }) => ({
                box: await made,
                folder,
              }))
            )
        );

        const before = yield* Effect.promise(async () => await access(kept));

        yield* Effect.promise(async () => {
          await kept.destroy();
        });

        yield* Effect.promise(async () => {
          await Promise.all(
            swapped.map(async ({ box }) => {
              await box.destroy();
            })
          );
        });

        yield* Effect.promise(async () => {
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
        });

        const later = nativeSandbox(options);

        const resumed = yield* destroyWhenScopeCloses(
          async () => await later.resume({ id: kept.id })
        );

        expect(
          resumed === null
            ? "not resumed"
            : yield* Effect.promise(async () => await access(resumed))
        ).toBe(before);

        expect(
          yield* Effect.promise(
            async () =>
              await Promise.all(
                swapped.map(
                  async ({ box }) => await later.resume({ id: box.id })
                )
              )
          )
        ).toStrictEqual([null, null, null]);

        expect(yield* exists(`${target}/written.txt`)).toBeFalsy();
      })
    );

    it.live(
      "writes a filesystem.allowWrite folder named like a sandbox folder, but not another sandbox's folder in baseDir",
      Effect.fnUntraced(function* writesAFilesystemAllowwrite() {
        const { writable } = foldersFor("named");

        const baseDir = `${writable}/boxes`;
        const plugin = `${root}/named/code/tanstack-sandbox-plugin`;

        yield* createFolders(baseDir, plugin);

        const provider = nativeSandbox({
          baseDir,
          filesystem: { allowWrite: [writable, plugin] },
        });

        const own = yield* destroyWhenScopeCloses(
          async () => await provider.create({})
        );

        const other = yield* destroyWhenScopeCloses(
          async () => await provider.create({})
        );

        const result = yield* Effect.promise(
          async () =>
            await own.process.exec(
              [
                writeThenSay(`${plugin}/written.txt`, "plugin-written"),
                writeThenSay(
                  `${other.id}/workspace/written.txt`,
                  "other-written"
                ),
                `${mayFail(rewriteRecord(other.id))} && echo record-written`,
              ].join("; ")
            )
        );

        expect(result.stdout).toBe("plugin-written\n");
      })
    );

    it.live(
      "writes its own home, but not the home or the temp folder of another sandbox, when baseDir is in dir",
      Effect.fnUntraced(function* writesOnlyItsOwnHome() {
        const dir = `${root}/boxes-in-dir`;

        yield* createFolders(dir);

        const provider = nativeSandbox({ baseDir: `${dir}/.sandboxes`, dir });

        const own = yield* destroyWhenScopeCloses(
          async () => await provider.create({})
        );

        const other = yield* destroyWhenScopeCloses(
          async () => await provider.create({})
        );

        const result = yield* Effect.promise(
          async () =>
            await own.process.exec(
              [
                writeThenSay(`${own.id}/home/.profile`, "own-written"),
                writeThenSay(`${other.id}/home/.profile`, "home-written"),
                writeThenSay(`${other.id}/tmp/written.txt`, "temp-written"),
              ].join("; ")
            )
        );

        expect(result.stdout).toBe("own-written\n");
      })
    );

    it.live.each([
      { name: "dir", options: (area: string) => ({ dir: area }) },
      {
        name: "another filesystem.allowWrite entry",
        options: () => ({}),
      },
    ])(
      "cannot write the home of another sandbox through a link that a command left at a filesystem.allowWrite entry inside $name",
      Effect.fnUntraced(function* cannotWriteThroughEntry({ name, options }) {
        const area = `${root}/entry-in-${name === "dir" ? "dir" : "entry"}`;
        const cache = `${area}/cache`;

        yield* createFolders(cache);

        const provider = nativeSandbox({
          baseDir: `${area}/.sandboxes`,
          filesystem: { allowWrite: [area, cache] },
          ...options(area),
        });

        const victim = yield* destroyWhenScopeCloses(
          async () => await provider.create({})
        );

        const planted = yield* Effect.promise(
          async () =>
            await victim.process.exec(
              `rm -rf ${quote(cache)} && ln -s ${quote(victim.id)} ${quote(cache)}`
            )
        );

        expect(planted.exitCode).toBe(0);

        const later = yield* destroyWhenScopeCloses(
          async () => await provider.create({})
        );

        const result = yield* Effect.promise(
          async () =>
            await later.process.exec(
              [
                writeThenSay(`${victim.id}/home/evil`, "victim-written"),
                writeThenSay(`${area}/file`, "area-written"),
              ].join("; ")
            )
        );

        expect(result.stdout).toBe("area-written\n");
      })
    );

    it.live.each([
      {
        entry: "shared/tool",
        leadsTo: "shared",
        name: "dir leads to a folder above the entry",
        options: (area: string) => ({ dir: area }),
      },
      {
        entry: "shared/tool",
        leadsTo: "shared",
        name: "another entry leads to a folder above the entry",
        options: () => ({}),
      },
      {
        entry: "via/tool",
        leadsTo: "shared/tool",
        name: "dir leads to the folder that the entry names through a link",
        options: (area: string) => ({ dir: area }),
      },
      {
        entry: "shared/tool",
        leadsTo: ".",
        name: "another entry leads to a folder above both entries",
        options: () => ({}),
      },
    ])(
      "cannot take a filesystem.allowWrite entry from later sandboxes and forks with a link: one in $name",
      Effect.fnUntraced(function* keepsOtherEntry({ entry, leadsTo, options }) {
        const world = yield* onHost(
          Effect.gen(function* makeWorld() {
            const fs = yield* FileSystem.FileSystem;

            return yield* fs.makeTempDirectory({
              directory: root,
              prefix: "taken-",
            });
          })
        );

        const area = `${world}/area`;
        const planted = `${area}/out`;
        const target = `${world}/${leadsTo}`;
        const shared = `${world}/shared`;
        const tool = `${shared}/tool`;

        yield* createFolders(planted, tool, `${world}/boxes`);

        yield* linkTo(shared, `${world}/via`);

        const given = options(area);

        const provider = nativeSandbox({
          ...given,
          baseDir: `${world}/boxes`,
          filesystem: {
            allowWrite: [
              ...("dir" in given ? [] : [area]),
              planted,
              `${world}/${entry}`,
            ],
          },
          fork: true,
        });

        const first = yield* destroyWhenScopeCloses(
          async () => await provider.create({})
        );

        const { exitCode } = yield* Effect.promise(
          async () =>
            await first.process.exec(
              `rmdir ${quote(planted)} && ln -s ${quote(target)} ${quote(planted)}`
            )
        );

        expect(exitCode).toBe(0);

        const later = yield* destroyWhenScopeCloses(
          async () => await provider.create({})
        );

        const fork = yield* destroyWhenScopeCloses(
          async () => await first.fork?.()
        );

        yield* Effect.promise(async () => {
          await Promise.all(
            Record.toEntries({ fork, later }).map(async ([name, box]) => {
              await box?.process.exec(
                `echo x > ${quote(tool)}/${name}; echo x > ${quote(shared)}/${name}`
              );
            })
          );
        });

        const written = yield* onHost(
          Effect.gen(function* listShared() {
            const fs = yield* FileSystem.FileSystem;

            return yield* fs.readDirectory(shared, {
              recursive: true,
            });
          })
        );

        expect(written.toSorted()).toStrictEqual([
          "tool",
          "tool/fork",
          "tool/later",
        ]);
      })
    );

    it.live(
      "writes its own home and temp folder when dir and baseDir name the same folder in different case",
      Effect.fnUntraced(function* writesHomeInAnyCase() {
        yield* createFolders(`${root}/Spelled`, `${root}/spelled/.sandboxes`);

        const result = yield* Effect.promise(
          async () =>
            await inSandbox(
              {
                baseDir: `${root}/spelled/.sandboxes`,
                dir: `${root}/Spelled`,
                filesystem: { denyWrite: [`${root}/Spelled/.sandboxes`] },
              },
              'echo x > "$HOME/file" && echo x > "$TMPDIR/file" && echo written'
            )
        );

        expect(result.stdout).toBe("written\n");
      })
    );

    it.live(
      "renames and removes node_modules in dir when filesystem.allowWrite names a folder inside it",
      Effect.fnUntraced(function* renamesAndRemovesNode() {
        const dir = `${root}/inside/work`;
        const cache = `${dir}/node_modules/.cache/tool`;

        yield* createFolders(cache);

        const result = yield* Effect.promise(
          async () =>
            await inSandbox(
              { dir, filesystem: { allowWrite: [cache] } },
              [
                "mv node_modules modules.old",
                "mv modules.old node_modules",
                "rm -rf node_modules",
                "mkdir -p node_modules/.cache/tool",
                "echo x > node_modules/.cache/tool/written.txt",
                "echo done",
              ].join(" && ")
            )
        );

        expect(result.stdout).toBe("done\n");

        expect(yield* exists(`${cache}/written.txt`)).toBeTruthy();
      })
    );

    it.live(
      "cannot point a filesystem.allowWrite entry that a link outside dir leads into dir elsewhere",
      Effect.fnUntraced(function* cannotPointAFilesystem() {
        const { target, writable } = foldersFor("through-link");

        const dir = `${writable}/work`;
        const link = `${writable}/cache-link`;

        yield* createFolders(
          `${dir}/node_modules/.cache/tool`,
          `${target}/tool`
        );

        yield* onHost(
          Effect.gen(function* makeLink() {
            const fs = yield* FileSystem.FileSystem;

            yield* fs.symlink(`${dir}/node_modules/.cache`, link);
          })
        );

        const options = { dir, filesystem: { allowWrite: [`${link}/tool`] } };

        yield* Effect.promise(async () => {
          await inSandbox(
            options,
            `rm -rf node_modules/.cache && ln -s ${quote(target)} node_modules/.cache`
          );
        });

        const planted = `${link}/tool/planted`;

        yield* Effect.promise(async () => {
          await inSandbox(options, `echo x > ${quote(planted)}`);
        });

        expect(yield* exists(`${target}/tool/planted`)).toBeFalsy();
      })
    );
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
  Effect.gen(function* createWorld() {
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

    beforeAll(
      () =>
        Effect.gen(function* setUp() {
          root = yield* onHost(
            Effect.gen(function* makeRoot() {
              const fs = yield* FileSystem.FileSystem;

              return yield* fs.realPath(
                yield* fs.makeTempDirectory({ prefix: "seatbelt-entries-" })
              );
            })
          );

          yield* Effect.addFinalizer(() =>
            onHost(
              Effect.gen(function* removeRoot() {
                const fs = yield* FileSystem.FileSystem;

                yield* fs.remove(root, { force: true, recursive: true });
              })
            ).pipe(Effect.orDie)
          );

          volume = yield* caseSensitiveVolume;
        }).pipe(Effect.timeout("10 seconds")),
      60_000
    );

    afterAll(() => {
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
    });

    it.live(
      "renames node_modules in dir when an entry reaches a folder inside it through a missing folder and ..",
      Effect.fnUntraced(function* renamesNodeModulesIn() {
        const dir = `${root}/dotdot/work`;
        const outside = `${root}/dotdot/outside`;

        yield* createFolders(`${dir}/node_modules/.cache`, outside);

        yield* linkTo(`${dir}/node_modules`, `${outside}/modules`);

        const result = yield* Effect.promise(
          async () =>
            await inSandbox(
              {
                dir,
                filesystem: {
                  allowWrite: [`${outside}/missing/../modules/.cache`],
                },
              },
              "mv node_modules modules.old && mv modules.old node_modules && echo done"
            )
        );

        expect(result.stdout).toBe("done\n");
      })
    );

    it.live(
      "grants the folder that the lookup reached at create, also after a link on the entry's path points elsewhere, as spec/sandbox_native/allow_write.spock says",
      Effect.fnUntraced(function* grantsTheFolderThat() {
        const folders = {
          f1: `${root}/relink/one/target`,
          f2: `${root}/relink/two/target`,
        };

        const via = `${root}/relink/via`;

        yield* createFolders(
          `${root}/relink/one/deep`,
          folders.f1,
          `${root}/relink/two/deep`,
          folders.f2
        );

        yield* linkTo(`${root}/relink/one/deep`, via);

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
              .map(([name, folder]) =>
                writeThenSay(`${folder}/probe.txt`, name)
              )
              .join("; ")
          );

          const [name, ...more] = stdout.split("\n").filter(Boolean);

          expect(more).toStrictEqual([]);

          return name === undefined ? null : { Some: name };
        };

        const create = async (name: string) => {
          trace.step("begin_create", [name], {
            [`phase[${name}]`]: "Creating",
          });

          const box = await provider.create({});

          boxes.push(box);

          trace.step("look_up", [name]);

          trace.step("create", [name], {
            [`granted[${name}]`]: await grantedTo(box),
            [`phase[${name}]`]: "Live",
          });

          return box;
        };

        yield* Effect.addFinalizer(() => destroyAll(boxes));

        const first = yield* Effect.promise(async () => await create("b1"));

        yield* linkTo(`${root}/relink/two/deep`, via);

        trace.step("relink", ["f2"], { leads_to: "f2" });

        trace.saw({
          "granted[b1]": yield* Effect.promise(
            async () => await grantedTo(first)
          ),
        });

        yield* Effect.promise(async () => {
          await create("b2");
        });

        yield* Effect.promise(async () => {
          await Promise.all(
            boxes.map(async (box) => {
              await box.destroy();
            })
          );
        });

        for (const name of ["b1", "b2"]) {
          trace.step("destroy", [name], { [`phase[${name}]`]: "Destroyed" });
        }

        const rootDir = yield* repository;

        const report = yield* Effect.promise(
          async () =>
            await runSpockTrace(
              {
                model: "allow_write",
                ndjson: trace.toNdjson(),
                spec: "spec/sandbox_native/allow_write.spock",
              },
              { rootDir }
            )
        );

        entryCoverage.record(report, trace.lines());

        expect(report.outcome).toStrictEqual({ kind: "matches" });
      })
    );

    const worksInTheUsersProject = Effect.fnUntraced(function* linkOutcome(
      spelling: string
    ) {
      const world = `${root}/linked-${uuidV4Unsafe()}`;
      const folders = { f1: `${world}/project`, f2: `${world}/other` };
      const link = `${world}/area/link`;

      yield* createFolders(...Record.values(folders), `${world}/area`);

      yield* linkTo(folders.f1, link);

      yield* linkTo(`${world}/area`, `${world}/via`);

      yield* linkTo(link, `${world}/hop`);

      const trace = createTrace({
        leads_to: { Some: "f1" },
        project: "f1",
      });

      const nameOf = (folder: string) =>
        Option.match(
          Record.findFirst(folders, (at) => at === folder),
          { onNone: () => null, onSome: ([name]) => ({ Some: name }) }
        );

      const linkNow = onHost(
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

      const createIn = Effect.fnUntraced(function* createIn(name: string) {
        const box = yield* Effect.promise(
          async () => await provider.create({})
        );

        trace.step("create", [name], {
          [`phase[${name}]`]: "Live",
          [`works_in[${name}]`]: nameOf(box.workspaceRoot ?? ""),
        });

        return box;
      });

      const first = yield* createIn("b1");

      yield* Effect.promise(
        async () => await first.process.exec(`rm ${quote(link)}`)
      );

      trace.step("remove", ["b1"], { leads_to: yield* linkNow });

      yield* Effect.promise(
        async () =>
          await first.process.exec(`ln -s ${quote(folders.f2)} ${quote(link)}`)
      );

      trace.step("point_at", ["b1", "f2"], { leads_to: yield* linkNow });

      yield* Effect.promise(async () => {
        await first.destroy();
      });

      trace.step("destroy", ["b1"], { "phase[b1]": "Destroyed" });

      const second = yield* createIn("b2");

      yield* Effect.promise(async () => {
        await second.destroy();
      });

      const rootDir = yield* repository;

      const report = yield* Effect.promise(
        async () =>
          await runSpockTrace(
            {
              model: "linked_dir",
              ndjson: trace.toNdjson(),
              spec: "spec/sandbox_native/allow_write.spock",
            },
            { rootDir }
          )
      );

      linkCoverage.record(report, trace.lines());

      return report.outcome;
    });

    for (const { name: spellingName, spelling } of [
      { name: "a clean path", spelling: "area/link" },
      { name: "a / at the end", spelling: "area/link/" },
      { name: "a . in it", spelling: "area/./link" },
      { name: "a link above it", spelling: "via/link" },
      { name: "a link that leads to it", spelling: "hop" },
    ]) {
      it.live.skipIf(isLinux)(
        `works in the user's project after a command tried to remove the link that dir names and to point it at another one, with ${spellingName}, as spec/sandbox_native/allow_write.spock says`,
        Effect.fnUntraced(function* worksInTheUsers() {
          expect(yield* worksInTheUsersProject(spelling)).toStrictEqual({
            kind: "matches",
          });
        })
      );
    }

    it.live.each([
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
      {
        entry: "via-area/key",
        moves: "area/up",
        name: "a link in a folder that commands may write",
      },
    ])(
      "hands out no sandbox that can read the file of a secrets.deny.files entry that leads through $name, also once a command tried to lead it elsewhere, as spec/sandbox_native/allow_write.spock says",
      Effect.fnUntraced(function* handsOutNoSandbox({ entry, moves }) {
        const world = `${root}/denied-${uuidV4Unsafe()}`;
        const folders = { f1: `${world}/named`, f2: `${world}/other` };
        const moved = `${world}/${moves}`;
        const isChain = moves === "chain";

        yield* createFolders(
          `${world}/area/up`,
          ...Record.values(folders).map((folder) => `${folder}/sub`)
        );

        yield* onHost(
          Effect.gen(function* makeKeys() {
            const fs = yield* FileSystem.FileSystem;

            yield* Effect.forEach(
              Record.toEntries(folders),
              ([name, folder]) => fs.writeFileString(`${folder}/key`, name),
              { discard: true }
            );

            yield* fs.symlink(`${folders.f1}/sub/../key`, `${world}/named-key`);

            yield* fs.symlink(`${folders.f1}/sub`, `${world}/area/link`);

            yield* fs.symlink(folders.f1, `${world}/area/up/hop`);

            yield* fs.symlink(folders.f2, `${folders.f2}/sub/hop`);

            yield* fs.symlink(`${world}/area/up/hop`, `${world}/via-area`);

            yield* fs.symlink(`${folders.f1}/sub`, `${world}/link`);

            yield* chainOfLinks(`${folders.f1}/sub`, `${world}/chain`);
          })
        );

        const trace = createTrace({
          leads_to: "f1",
          named: "f1",
          loose: isLinux && moves.startsWith("area/"),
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

        const linkNow = Effect.fnUntraced(function* linkNow() {
          return yield* ChildProcessSpawner.ChildProcessSpawner.pipe(
            Effect.flatMap((spawner) =>
              spawner.string(
                ChildProcess.make("/bin/cat", [`${world}/${entry}`])
              )
            ),
            Effect.provide(hostWithCommands)
          );
        });

        yield* Effect.forEach(
          [0, 1],
          Effect.fnUntraced(function* createAt(at) {
            const name = `b${at + 1}`;

            const [made] = yield* Effect.promise(
              async () => await Promise.allSettled([provider.create({})])
            );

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

            const { stdout } = yield* Effect.promise(
              async () => await box.process.exec(readKeys)
            );

            const denied = Record.keys(folders).filter(
              (folder) => !stdout.includes(folder)
            );

            trace.step("create", [name], {
              [`denies[${name}]`]:
                denied.length === 0 ? null : { Some: denied[0] },
              [`phase[${name}]`]: "Live",
            });

            yield* Effect.promise(
              async () => await box.process.exec(pointAtOther)
            );

            trace.step("point_at", [name, "f2"], {
              leads_to: yield* linkNow(),
            });

            yield* Effect.promise(async () => {
              await box.destroy();
            });

            trace.step("destroy", [name], { [`phase[${name}]`]: "Destroyed" });
          }),
          { discard: true }
        );

        const rootDir = yield* repository;

        const report = yield* Effect.promise(
          async () =>
            await runSpockTrace(
              {
                model: "denied_path",
                ndjson: trace.toNdjson(),
                spec: "spec/sandbox_native/allow_write.spock",
              },
              { rootDir }
            )
        );

        linkCoverage.record(report, trace.lines());

        expect(report.outcome).toStrictEqual({ kind: "matches" });
      })
    );

    it.live(
      "denies the file that a secrets.deny.files entry leads to after the host changed a link on its path while the sandbox lives",
      Effect.fnUntraced(function* deniesTheFileThat() {
        const world = `${root}/host-${uuidV4Unsafe()}`;
        const config = `${world}/config`;
        const key = isLinux ? `${world}/new/key` : `${config}/key`;

        yield* createFolders(`${world}/old`, `${world}/new`);

        yield* linkTo(`${world}/old`, config);

        const box = yield* destroyWhenScopeCloses(
          async () =>
            await nativeSandbox({
              filesystem: { allowWrite: [`${world}/old`, `${world}/new`] },
              secrets: { deny: { files: [`${config}/key`] } },
            }).create({})
        );

        if (isLinux) {
          yield* linkTo(`${world}/new`, config);
        } else {
          yield* onHost(
            FileSystem.FileSystem.pipe(
              Effect.flatMap((fs) => fs.remove(config))
            )
          );

          yield* createFolders(config);
        }

        yield* onHost(
          FileSystem.FileSystem.pipe(
            Effect.flatMap((fs) => fs.writeFileString(key, "secret"))
          )
        );

        const { stdout } = yield* Effect.promise(
          async () => await box.process.exec(`cat ${quote(key)}`)
        );

        expect(stdout).toBe("");
      })
    );

    it.live(
      "lets no command put a link at a missing folder that a secrets.deny.files entry enters and leaves again: macOS lets it make the folder, Linux holds the folder empty",
      Effect.fnUntraced(function* letsNoCommandPut() {
        const dir = `${root}/missing-${uuidV4Unsafe()}`;

        yield* createFolders(dir);

        const { stdout } = yield* Effect.promise(
          async () =>
            await inSandbox(
              { dir, secrets: { deny: { files: [`${dir}/dist/../.env`] } } },
              `${mayFail("ln -s /tmp dist")}; [ -L dist ] && echo link; ${mayFail("mkdir dist")} && echo made; [ -d dist ] && echo folder`
            )
        );

        expect(stdout).toBe(isLinux ? "folder\n" : "made\nfolder\n");
      })
    );

    it.live(
      "grants a folder that is listed next to a link to it, which another entry holds",
      Effect.fnUntraced(function* grantsAFolderThat() {
        const world = `${root}/twice-${uuidV4Unsafe()}`;

        yield* createFolders(`${world}/area`, `${world}/target`);

        if (!isLinux) {
          yield* linkTo(`${world}/target`, `${world}/area/link`);
        }

        const { stdout } = yield* Effect.promise(
          async () =>
            await inSandbox(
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
            )
        );

        expect(stdout).toBe("granted\n");
      })
    );

    const dirThroughLinks = Effect.fnUntraced(function* dirThroughLinks(
      links: number
    ) {
      const world = `${root}/chain-${uuidV4Unsafe()}`;

      yield* createFolders(`${world}/project`);

      yield* onHost(chainOfLinks(`${world}/project`, `${world}/dir`, links));

      return `${world}/dir`;
    });

    it.live(
      "works in a dir that leads through as many links as the provider follows",
      Effect.fnUntraced(function* worksInADir() {
        const dir = yield* dirThroughLinks(linkLimit);

        const { stdout } = yield* Effect.promise(
          async () => await inSandbox({ dir }, "echo ok")
        );

        expect(stdout).toBe("ok\n");
      })
    );

    it.live(
      "refuses a dir that leads through more links than the provider follows",
      Effect.fnUntraced(function* refusesADirThat() {
        const dir = yield* dirThroughLinks(linkLimit + 1);

        yield* Effect.promise(async () => {
          await expect(nativeSandbox({ dir }).create({})).rejects.toThrow(
            /leads through more than 32 symbolic links/u
          );
        });
      })
    );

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

    it.live(
      "keeps dir read-only under a file write deny when an entry differs from it only in case, also on a case-sensitive volume, where Seatbelt still matches paths without case and Linux tells the two folders apart",
      Effect.fnUntraced(function* keepsDirReadOnly() {
        yield* createFolders(`${volume}/Work`, `${volume}/work`);

        const box = yield* destroyWhenScopeCloses(
          async () =>
            await nativeSandbox({
              dir: `${volume}/Work`,
              filesystem: { allowWrite: [`${volume}/work`] },
            }).create({ policy: { capabilities: { fileWrite: "deny" } } })
        );

        const result = yield* Effect.promise(
          async () =>
            await box.process.exec(
              [
                writeThenSay(`${volume}/Work/dir.txt`, "dir-written"),
                writeThenSay(`${volume}/work/entry.txt`, "entry-written"),
              ].join("; ")
            )
        );

        expect(result.stdout).toBe(isLinux ? "entry-written\n" : "");
      })
    );

    it.live.each([
      { boxes: "boxes", where: "beside it" },
      { boxes: "area/dir/boxes", where: "in it" },
    ])(
      "keeps dir read-only under a file write deny when an entry holds it, with the sandbox's own folders $where",
      Effect.fnUntraced(function* keepsHeldDirReadOnly({ boxes }) {
        const base = `${volume}/held-${boxes.replaceAll("/", "-")}`;
        const dir = `${base}/area/dir`;

        yield* createFolders(`${dir}/sub`, `${base}/${boxes}`);

        const box = yield* destroyWhenScopeCloses(
          async () =>
            await nativeSandbox({
              dir,
              baseDir: `${base}/${boxes}`,
              filesystem: { allowWrite: [`${base}/area`] },
            }).create({ policy: { capabilities: { fileWrite: "deny" } } })
        );

        const result = yield* Effect.promise(
          async () =>
            await box.process.exec(
              [
                writeThenSay(`${dir}/file.txt`, "dir"),
                writeThenSay(`${dir}/sub/file.txt`, "below-dir"),
                writeThenSay(`${base}/area/file.txt`, "entry"),
                'echo x > "$HOME/file.txt" && echo home',
                'echo x > "$TMPDIR/file.txt" && echo temp',
              ].join("; ")
            )
        );

        expect(result.stdout).toBe("entry\nhome\ntemp\n");
      })
    );

    it.live(
      "denies a filesystem.denyWrite pattern in any case on a case-sensitive volume, as Seatbelt compares paths, and only in its own case on Linux",
      Effect.fnUntraced(function* deniesAFilesystemDenywrite() {
        const dir = `${volume}/deny-case`;

        yield* createFolders(dir);

        const { stdout } = yield* Effect.promise(
          async () =>
            await inSandbox(
              { dir, filesystem: { denyWrite: [".envrc", "a/.VS*"] } },
              [
                writeThenSay(".ENVRC", "upper"),
                writeThenSay(".envrc", "lower"),
                `${mayFail("mkdir -p a/.vscode")} && echo folder`,
                writeThenSay("other", "other"),
              ].join("; ")
            )
        );

        expect(stdout).toBe(isLinux ? "upper\nother\n" : "other\n");
      })
    );
  }
);
