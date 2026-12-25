import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import type { SandboxHandle } from "@tanstack/ai-sandbox";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as UserDirectories from "effect/persistence/UserDirectories";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { createCoverageTracker, createTrace } from "vitest-spock";
import { runSpockTrace } from "vitest-spock/node";

import { FolderIdentity } from "../../src/platform/record.ts";
import { removeSandbox } from "../../src/sandbox/sandbox.ts";
import { pinnedBaseFolder } from "../../src/workspace/baseFolder.ts";
import { folderIdentity } from "../../src/workspace/folders.ts";
import { quote } from "../native.test-utils.ts";
import {
  isLinux,
  isSupported,
  native,
  nativeSandbox,
} from "../platform.test-utils.ts";
import type { NativeSandboxOptions } from "../platform.test-utils.ts";
import {
  eventually,
  exFatVolume,
  hostWithCommands,
  hostWithPlatform,
  onHost,
  recordOf,
} from "../sandbox.test-utils.ts";
import { recordFieldsOf } from "../sandbox/copies/copies.test-utils.ts";

const sh = Effect.fnUntraced(function* sh(
  script: string,
  args: readonly string[]
) {
  return yield* Effect.gen(function* runScript() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    return yield* spawner.string(
      ChildProcess.make("/bin/sh", ["-c", script, "sh", ...args])
    );
  }).pipe(Effect.provide(hostWithCommands));
});

interface World {
  readonly base: string;
  readonly d1: string;
  readonly d2: string;
  readonly root: string;
}

const createWorld = Effect.fnUntraced(function* createWorld() {
  const root = yield* onHost(
    Effect.gen(function* createFolders() {
      const fs = yield* FileSystem.FileSystem;

      return yield* fs.realPath(
        yield* fs.makeTempDirectory({ prefix: "seatbelt-record-" })
      );
    })
  );

  yield* sh(
    'mkdir "$1/boxes" "$1/d1" "$1/d2" && ln -s . "$1/up" && ln -s "$1/d1" "$1/link" && echo files > "$1/d1/keep"',
    [root]
  );

  return {
    base: `${root}/boxes`,
    d1: `${root}/d1`,
    d2: `${root}/d2`,
    root,
  } satisfies World;
});

const existing = Effect.fnUntraced(function* existing(
  paths: readonly string[]
) {
  const listed = yield* sh(
    'for path in "$@"; do [ -e "$path" ] && echo "$path"; done; :',
    [...paths]
  );

  return listed.split("\n").filter((line) => line !== "");
});

interface Restart {
  readonly change?: string;
  readonly creator: (world: World) => NativeSandboxOptions;
  readonly destroyFirst?: boolean;
  readonly id?: (world: World, box: SandboxHandle) => string;
  readonly gone: (world: World, box: SandboxHandle) => readonly string[];
  readonly kept: (world: World, box: SandboxHandle) => readonly string[];
  readonly restart: (world: World, box: SandboxHandle) => NativeSandboxOptions;
}

const afterRestart = Effect.fnUntraced(function* afterRestart(
  scenario: Restart
) {
  const world = yield* createWorld();

  const box = yield* Effect.promise(
    async () =>
      await nativeSandbox({
        baseDir: world.base,
        ...scenario.creator(world),
      }).create({})
  );

  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      await box.destroy().catch(() => null);
    }).pipe(
      Effect.andThen(sh('chmod -R u+rwx "$1"; rm -rf "$1"', [world.root])),
      Effect.orDie
    )
  );

  yield* Effect.promise(async () => {
    await box.fs.write("kept", "the user's files");
  });

  if (scenario.destroyFirst === true) {
    yield* Effect.promise(async () => {
      await box.destroy();
    });
  }

  if (scenario.change !== undefined) {
    yield* sh(scenario.change, [box.id, world.d1]);
  }

  const restarted = nativeSandbox({
    baseDir: world.base,
    ...scenario.restart(world, box),
  });

  const id = scenario.id?.(world, box) ?? box.id;

  const resumed = yield* Effect.promise(
    async () => await restarted.resume({ id })
  );

  yield* Effect.promise(async () => {
    await restarted.destroy({ id });
  });

  const kept = scenario.kept(world, box);
  const gone = scenario.gone(world, box);

  return {
    gone: yield* existing(gone),
    kept: yield* existing(kept),
    resumed: resumed !== null,
    wanted: kept,
  };
}, Effect.scoped);

const named = (name: string) => (world: World) => ({
  dir: `${world.root}/${name}`,
  removeOnDestroy: true,
});

const direct = named("up/d1");

const copyName = "tanstack-sandbox-Copy01";

const copiedBase = ({ base }: World) => `${base}.copy`;

const idInCopiedBase = (world: World, { id }: SandboxHandle) =>
  `${copiedBase(world)}${id.slice(world.base.length)}`;

const keepFile = (world: World) => [`${world.d1}/keep`];

describe.skipIf(!isSupported)(
  "resume() and destroy() by id after a restart decide from the sandbox's record",
  () => {
    it.live(
      "refuses a clone that keeps its workspace when dir is that workspace, and keeps the workspace",
      Effect.fnUntraced(function* refusesACloneThat() {
        const outcome = yield* afterRestart({
          creator: () => ({ removeOnDestroy: false }),
          destroyFirst: true,
          gone: () => [],
          kept: (_world, box) => [`${box.workspaceRoot}/kept`],
          restart: (_world, box) => ({
            dir: box.workspaceRoot ?? "",
            removeOnDestroy: false,
          }),
        });

        expect(outcome).toStrictEqual({
          gone: [],
          kept: outcome.wanted,
          resumed: false,
          wanted: outcome.wanted,
        });
      })
    );

    it.live.each([
      {
        name: "without dir",
        restart: () => ({ removeOnDestroy: true }),
      },
      {
        name: "with dir on another folder",
        restart: (world: World) => ({ dir: world.d2, removeOnDestroy: true }),
      },
      {
        name: "that keeps dir",
        restart: (world: World) => ({ dir: world.d1, removeOnDestroy: false }),
      },
      {
        change:
          'mv "$2" "$2.moved" && mkdir "$2" && echo files > "$2/keep" && touch -t 200001010000 "$2"',
        name: "whose dir is now another, older folder",
        restart: direct,
      },
    ])(
      "refuses dir with removeOnDestroy for a provider $name, keeps dir and removes the sandbox folder",
      Effect.fnUntraced(function* refusesDirWithRemoveondestroy({
        change,
        restart,
      }) {
        const outcome = yield* afterRestart({
          ...(change !== undefined && { change }),
          creator: direct,
          gone: (_world, box) => [box.id],
          kept: (world) => [...keepFile(world), world.d2],
          restart,
        });

        expect(outcome).toStrictEqual({
          gone: [],
          kept: outcome.wanted,
          resumed: false,
          wanted: outcome.wanted,
        });
      })
    );

    it.live.each([
      {
        change: 'mv "$1" "$1.old" && cp -Rp "$1.old" "$1"',
        copy: (_world: World, box: SandboxHandle) => [box.id, `${box.id}.old`],
        name: "at its path",
      },
      {
        change: `cp -Rp "$1" "$(dirname "$1")/${copyName}"`,
        copy: (world: World, box: SandboxHandle) => [
          box.id,
          `${world.base}/${copyName}`,
        ],
        id: (world: World) => `${world.base}/${copyName}`,
        name: "next to it",
      },
      {
        baseDir: copiedBase,
        change: 'cp -Rp "$(dirname "$1")" "$(dirname "$1").copy"',
        copy: (world: World, box: SandboxHandle) => [
          box.id,
          idInCopiedBase(world, box),
        ],
        id: idInCopiedBase,
        name: "in a copy of baseDir",
      },
    ])(
      "refuses a copy of the sandbox folder $name with the record in it, and removes nothing",
      Effect.fnUntraced(function* refusesACopyOf({
        baseDir = ({ base }: World) => base,
        change,
        copy,
        id,
      }) {
        const outcome = yield* afterRestart({
          creator: direct,
          gone: () => [],
          kept: (world, box) => [...copy(world, box), ...keepFile(world)],
          restart: (world) => ({ ...direct(world), baseDir: baseDir(world) }),
          ...(id && { id }),
          change,
        });

        expect(outcome).toStrictEqual({
          gone: [],
          kept: outcome.wanted,
          resumed: false,
          wanted: outcome.wanted,
        });
      })
    );

    it.live(
      "resumes and removes dir with removeOnDestroy when the provider and the folders match the record",
      Effect.fnUntraced(function* resumesAndRemovesDir() {
        const outcome = yield* afterRestart({
          creator: direct,
          gone: (world, box) => [box.id, world.d1],
          kept: () => [],
          restart: direct,
        });

        expect(outcome).toStrictEqual({
          gone: [],
          kept: [],
          resumed: true,
          wanted: [],
        });
      })
    );

    it.live(
      "resumes and removes dir also when a command that may write baseDir left a ._ file beside the sandbox folder",
      Effect.fnUntraced(function* ignoresPlantedFile() {
        const world = yield* createWorld();

        const options = {
          ...direct(world),
          baseDir: world.base,
          filesystem: { allowWrite: [world.base] },
        };

        const { id, process } = yield* Effect.promise(
          async () => await nativeSandbox(options).create({})
        );

        const beside = `${world.base}/._${id.slice(world.base.length + 1)}`;

        yield* Effect.promise(
          async () => await process.exec(`: > ${quote(beside)}`)
        );

        expect(yield* existing([beside])).toStrictEqual(
          isLinux ? [beside] : []
        );

        const resumed = yield* Effect.promise(
          async () => await nativeSandbox(options).resume({ id })
        );

        yield* Effect.promise(async () => {
          await nativeSandbox(options).destroy({ id });
        });

        expect({
          left: yield* existing([id, world.d1]),
          resumed: resumed !== null,
        }).toStrictEqual({ left: [], resumed: true });
      })
    );

    it.live.each([
      {
        creator: () => ({ removeOnDestroy: true }),
        folder: "the clone workspace",
        path: "$1/workspace",
      },
      { creator: direct, folder: "dir", path: "$2" },
    ])(
      "resumes and removes a sandbox after a command moved the birth time of $folder back, as tar and rsync do on macOS",
      Effect.fnUntraced(function* resumesAndRemovesA({ creator, path }) {
        const outcome = yield* afterRestart({
          change: `touch -t 200001010000 "${path}"`,
          gone: (_world, box) => [box.id, box.workspaceRoot ?? ""],
          kept: () => [],
          restart: creator,
          creator,
        });

        expect(outcome).toStrictEqual({
          gone: [],
          kept: [],
          resumed: true,
          wanted: [],
        });
      })
    );

    it.live.each([
      { created: "link", restarted: "d1" },
      { created: "d1", restarted: "link" },
    ])(
      "keeps a linked dir and its folder when the sandbox was made with dir $created and the provider names it $restarted, resumes it and removes the sandbox folder",
      Effect.fnUntraced(function* keepsALinkedDir({ created, restarted }) {
        const outcome = yield* afterRestart({
          creator: named(created),
          gone: (_world, box) => [box.id],
          kept: (world) => [...keepFile(world), `${world.root}/link`],
          restart: named(restarted),
        });

        expect(outcome).toStrictEqual({
          gone: [],
          kept: outcome.wanted,
          resumed: true,
          wanted: outcome.wanted,
        });
      })
    );

    it.live.each(["", "/"])(
      "removes a dir that is a link, also with %j after it, keeps the folder it leads to, and makes dir again at the next create(), as localProcessSandbox does",
      Effect.fnUntraced(function* removesADirThat(after) {
        const world = yield* createWorld();

        const link = `${world.root}/link`;

        const provider = nativeSandbox({
          baseDir: world.base,
          dir: `${link}${after}`,
          removeOnDestroy: true,
        });

        yield* Effect.addFinalizer(() =>
          sh('rm -rf "$1"', [world.root]).pipe(Effect.orDie)
        );

        const box = yield* Effect.promise(
          async () => await provider.create({})
        );

        yield* Effect.promise(async () => {
          await provider.destroy({ id: box.id });
        });

        expect(
          yield* existing([link, box.id, ...keepFile(world)])
        ).toStrictEqual(keepFile(world));

        const next = yield* Effect.promise(
          async () => await provider.create({})
        );

        yield* Effect.promise(async () => {
          await next.fs.write("new", "x");
        });

        expect(yield* existing([`${link}/new`])).toStrictEqual([`${link}/new`]);

        yield* Effect.promise(async () => {
          await next.destroy();
        });
      })
    );

    it.live(
      "removes dir and the sandbox folder through the handle that create() returned, also when the record on disk is gone",
      Effect.fnUntraced(function* removesDirAndThe() {
        const world = yield* createWorld();

        yield* Effect.addFinalizer(() =>
          sh('rm -rf "$1"', [world.root]).pipe(Effect.orDie)
        );

        const box = yield* Effect.promise(
          async () =>
            await nativeSandbox({
              baseDir: world.base,
              ...direct(world),
            }).create({})
        );

        yield* sh(native.removeRecord('"$1"'), [box.id]);

        yield* Effect.promise(async () => {
          await box.destroy();
        });

        expect(yield* existing([box.id, world.d1])).toStrictEqual([]);
      })
    );
  }
);

const removalCoverage = createCoverageTracker();

const createLinkedWorld = Effect.fnUntraced(function* createLinkedWorld(
  isLink: boolean,
  removable: boolean
) {
  const { base, root } = yield* createWorld();

  yield* sh(
    [
      'mkdir "$1/real" "$1/one" "$1/two" && echo files > "$1/real/keep"',
      'ln -s "$1/one" "$1/to"',
      isLink
        ? 'ln -s "$1/real" "$1/one/dir" && ln -s "$1/real" "$1/two/dir"'
        : 'cp -R "$1/real" "$1/one/dir" && cp -R "$1/real" "$1/two/dir"',
    ].join(" && "),
    [root]
  );

  const options = {
    baseDir: base,
    dir: `${root}/to/dir`,
    removeOnDestroy: true,
  };

  const provider = nativeSandbox(options);

  const { id } = yield* Effect.promise(async () => await provider.create({}));

  const mode = Effect.fnUntraced(function* mode(bits: string) {
    return yield* sh('chmod "$2" "$1/one"', [root, bits]);
  });

  yield* mode(removable ? "755" : "555");

  const trace = createTrace({
    is_link: isLink,
    leads_to: "d1",
    recorded: "d1",
    removable,
  });

  const now = Effect.fnUntraced(function* now() {
    const record = yield* recordOf(id).pipe(Effect.orElseSucceed(() => ""));

    const one = `${root}/one/dir`;
    const two = `${root}/two/dir/keep`;

    const there = yield* existing([id, one, two, `${root}/real/keep`]);

    return {
      sandbox: there.includes(id) || record !== "",
      target: there.includes(`${root}/real/keep`),
      "there[d1]": there.includes(one),
      "there[d2]": there.includes(two),
    };
  });

  const destroy = Effect.fnUntraced(function* destroy() {
    const before = yield* now();

    const [call] = yield* Effect.promise(
      async () => await Promise.allSettled([provider.destroy({ id })])
    );

    if (before.sandbox) {
      trace.step("check");
    }

    const ended = call.status === "rejected" ? "fail" : "remove";

    trace.step(before.sandbox ? ended : "destroy_gone", [], {
      call: call.status === "rejected" ? "Rejected" : "Resolved",
      ...(yield* now()),
    });

    return call.status === "rejected" ? String(call.reason) : "";
  });

  const destroyByTarget = Effect.fnUntraced(function* destroyByTarget() {
    yield* Effect.promise(async () => {
      await nativeSandbox({ ...options, dir: `${root}/real` }).destroy({ id });
    });

    trace.step("check_target");

    trace.step("remove", [], { call: "Resolved", ...(yield* now()) });
  });

  const destroyWhileLinkMoves = Effect.fnUntraced(
    function* destroyWhileLinkMoves() {
      const config = Result.getOrThrow(native.decodeOptions(options));

      const moved = yield* Effect.gen(function* removeWhileLinkMoves() {
        const fs = yield* FileSystem.FileSystem;
        const hasMoved = yield* Ref.make(false);

        const pointElsewhere = yield* Effect.cached(
          fs
            .remove(`${root}/to`)
            .pipe(
              Effect.andThen(fs.symlink(`${root}/two`, `${root}/to`)),
              Effect.andThen(Ref.set(hasMoved, true))
            )
        );

        yield* removeSandbox(
          config,
          pinnedBaseFolder(config),
          Option.none(),
          id
        ).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readLink: (at) =>
              fs
                .readLink(at)
                .pipe(
                  Effect.tap(at === `${root}/to` ? pointElsewhere : Effect.void)
                ),
          })
        );

        return yield* Ref.get(hasMoved);
      }).pipe(
        Effect.scoped,
        Effect.provide([hostWithPlatform, UserDirectories.layer])
      );

      trace.step("check");

      trace.step("relink", ["d2"], { leads_to: "d2" });

      trace.step("remove", [], { call: "Resolved", ...(yield* now()) });

      return moved;
    }
  );

  const close = Effect.fnUntraced(function* close() {
    const repository = yield* onHost(
      Path.Path.pipe(
        Effect.flatMap((path) =>
          path.fromFileUrl(new URL("../../../..", import.meta.url))
        )
      )
    );

    const report = yield* Effect.promise(
      async () =>
        await runSpockTrace(
          {
            model: "removal",
            ndjson: trace.toNdjson(),
            spec: "spec/sandbox_native/folders_removal.spock",
          },
          { rootDir: repository }
        )
    );

    removalCoverage.record(report, trace.lines());

    const real = yield* existing([`${root}/real/keep`]);

    yield* mode("755");

    yield* Effect.promise(async () => {
      await provider.destroy({ id });
    });

    yield* sh('rm -rf "$1"', [root]);

    return { kept: real.length > 0, outcome: report.outcome };
  });

  return {
    allow: () =>
      Effect.gen(function* allow() {
        yield* mode("755");

        trace.step("allow", [], { removable: true });
      }),
    close,
    destroy,
    destroyByTarget,
    destroyWhileLinkMoves,
    root,
  };
});

const matchesAndKeeps = { kept: true, outcome: { kind: "matches" } };

describe.skipIf(!isSupported)(
  "destroy() of a dir that the user named through links, as spec/sandbox_native/folders_removal.spock says",
  () => {
    afterAll(() => {
      removalCoverage.assertCoverage({
        requireActions: removalCoverage
          .snapshot()
          .leafActions.filter((name) => name.startsWith("Removal::")),
      });
    });

    it.live(
      "removes the sandbox's own folders and rejects when dir is a link that it cannot remove, and resolves the next time",
      Effect.fnUntraced(function* removesTheSandboxS() {
        const world = yield* createLinkedWorld(true, false);

        expect(yield* world.destroy()).toContain(`${world.root}/one/dir`);

        expect(yield* world.destroy()).toBe("");

        expect(yield* world.close()).toStrictEqual(matchesAndKeeps);
      })
    );

    it.live(
      "keeps the record when it cannot remove a dir that is a folder, so the next destroy() removes the rest",
      Effect.fnUntraced(function* keepsTheRecordWhen() {
        const world = yield* createLinkedWorld(false, false);

        expect(yield* world.destroy()).toContain(`${world.root}/one/dir`);

        yield* world.allow();

        expect(yield* world.destroy()).toBe("");

        expect(yield* world.close()).toStrictEqual(matchesAndKeeps);
      })
    );

    it.live(
      "keeps a linked dir and the folder behind it when the provider names that folder",
      Effect.fnUntraced(function* keepsALinkedDir() {
        const world = yield* createLinkedWorld(true, true);

        yield* world.destroyByTarget();

        expect(yield* world.close()).toStrictEqual(matchesAndKeeps);
      })
    );

    it.live.each([{ isLink: false }, { isLink: true }])(
      "removes the dir that it compared with the record, not the one that a link above dir leads to meanwhile (dir is a link itself: $isLink)",
      Effect.fnUntraced(function* removesTheDirThat({ isLink }) {
        const world = yield* createLinkedWorld(isLink, true);

        expect(yield* world.destroyWhileLinkMoves()).toBeTruthy();

        expect(yield* world.close()).toStrictEqual(matchesAndKeeps);
      })
    );
  }
);

describe.skipIf(isLinux || !isSupported)("a sandbox on an exFAT volume", () => {
  let mount = "";

  const remount = Effect.fnUntraced(function* remount() {
    return yield* sh(
      `device="$(df "$1" | awk 'NR == 2 { print $1 }')" && /sbin/umount -f "$1" && /sbin/mount_exfat -o nobrowse "$device" "$1"`,
      [mount]
    );
  });

  beforeAll(
    Effect.fnUntraced(function* setUp() {
      mount = yield* exFatVolume;
    })
  );

  it.live(
    "keeps the folder that the user made again at the path of dir, which got the device and inode of the old one",
    Effect.fnUntraced(function* keepsTheFolderThat() {
      const world = yield* createWorld();

      const dir = `${mount}/project`;

      const options = { dir, baseDir: world.base, removeOnDestroy: true };

      const identity = Effect.fnUntraced(function* identity() {
        return yield* sh('stat -f "%d:%i" "$1"', [dir]);
      });

      const secondOfBirth = Effect.fnUntraced(function* secondOfBirth() {
        return yield* sh('printf %s "$(stat -f %B "$1")"', [dir]);
      });

      yield* Effect.addFinalizer(() =>
        sh('rm -rf "$1"', [world.root]).pipe(Effect.orDie)
      );

      const box = yield* Effect.promise(
        async () => await nativeSandbox(options).create({})
      );

      const before = yield* identity();

      const born = yield* secondOfBirth();

      yield* sh('rmdir "$1"', [dir]);

      yield* remount();

      yield* sh(
        'while [ "$(date +%s)" -le "$(($2 + 1))" ]; do sleep 0.05; done; mkdir "$1" && echo mine > "$1/new-work"',
        [dir, born]
      );

      expect(yield* identity()).toBe(before);

      const later = nativeSandbox(options);

      expect(
        yield* Effect.promise(async () => await later.resume({ id: box.id }))
      ).toBeNull();

      yield* Effect.promise(async () => {
        await later.destroy({ id: box.id });
      });

      expect(yield* existing([box.id, `${dir}/new-work`])).toStrictEqual([
        `${dir}/new-work`,
      ]);
    })
  );

  it.live(
    "resumes and removes dir after a remount that changed nothing",
    Effect.fnUntraced(function* resumesAndRemovesDir() {
      const world = yield* createWorld();

      const dir = `${mount}/kept`;

      const options = { dir, baseDir: world.base, removeOnDestroy: true };

      yield* Effect.addFinalizer(() =>
        sh('rm -rf "$1"', [world.root]).pipe(Effect.orDie)
      );

      const box = yield* Effect.promise(
        async () => await nativeSandbox(options).create({})
      );

      const identity = onHost(
        folderIdentity(dir).pipe(Effect.flatMap(Effect.fromOption))
      );

      const before = yield* identity;

      yield* remount();

      const after = yield* identity;

      expect(after).toStrictEqual({ ...before, born: after.born });
      expect(after.born - before.born).toBeLessThanOrEqual(1000);

      const later = nativeSandbox(options);

      expect(
        yield* Effect.promise(async () => await later.resume({ id: box.id }))
      ).not.toBeNull();

      yield* Effect.promise(async () => {
        await later.destroy({ id: box.id });
      });

      expect(yield* existing([box.id, dir])).toStrictEqual([]);
    })
  );

  it.live.each([
    { ends: "resumes and removes", isSame: true, later: 1000 },
    { ends: "keeps", isSame: false, later: 1001 },
  ])(
    "$ends dir and the sandbox folder when macOS shows them as born $later ms later than at create()",
    Effect.fnUntraced(function* showsLaterBirth({ isSame, later }) {
      const world = yield* createWorld();
      const dir = `${mount}/born-${later}-later`;
      const options = { dir, baseDir: world.base, removeOnDestroy: true };

      yield* Effect.addFinalizer(() =>
        sh('rm -rf "$1"', [world.root]).pipe(Effect.orDie)
      );

      const { id } = yield* Effect.promise(
        async () => await nativeSandbox(options).create({})
      );

      const earlier = (folder: string) =>
        onHost(
          folderIdentity(folder).pipe(
            Effect.flatMap(Effect.fromOption),
            Effect.map((found) => ({ ...found, born: found.born - later })),
            Effect.flatMap(Schema.encodeEffect(FolderIdentity))
          )
        );

      yield* sh(
        native.writeRecord(
          '"$1"',
          JSON.stringify({
            ...(yield* recordFieldsOf(id)),
            rootFolder: yield* earlier(id),
            workspaceFolder: yield* earlier(dir),
          })
        ),
        [id]
      );

      const resumed = yield* Effect.promise(
        async () => await nativeSandbox(options).resume({ id })
      );

      yield* Effect.promise(async () => {
        await nativeSandbox(options).destroy({ id });
      });

      expect({
        left: yield* existing([id, dir]),
        resumed: resumed !== null,
      }).toStrictEqual({
        left: isSame ? [] : [id, dir],
        resumed: isSame,
      });
    })
  );

  it.live(
    "is not resumed, because a command could write the ._ file that holds its record there",
    Effect.fnUntraced(function* isNotResumedBecause() {
      const options = {
        baseDir: `${mount}/boxes`,
        removeOnDestroy: false,
      };

      const box = yield* Effect.promise(
        async () => await nativeSandbox(options).create({})
      );

      yield* Effect.promise(async () => {
        await box.destroy();
      });

      expect(
        yield* Effect.promise(
          async () => await nativeSandbox(options).resume({ id: box.id })
        )
      ).toBeNull();
    })
  );

  it.live.each([
    {
      by: "a command tried to write",
      forge: async (box: SandboxHandle, from: string, to: string) => {
        await box.process.exec(`mv ${quote(from)} ${quote(to)}`);
      },
      name: "command",
      recorded: "Direct",
    },
    {
      by: "sandbox.fs wrote",
      forge: async (box: SandboxHandle, from: string, to: string) => {
        await box.fs.rename(from, to);
      },
      name: "fs",
      recorded: "Fork",
    },
  ])(
    "keeps dir when $by a record that says to remove it into that ._ file",
    Effect.fnUntraced(function* keepsDirDespiteForgery({
      forge,
      name,
      recorded,
    }) {
      const dir = `${mount}/forged-by-${name}`;
      const elsewhere = `${mount}/elsewhere`;
      const forged = `${dir}/forged`;

      yield* sh(
        'mkdir -p "$1/boxes" "$2" "$1/scratch" && echo mine > "$1/keep"',
        [dir, elsewhere]
      );

      const options = {
        dir,
        baseDir: `${dir}/boxes`,
        removeOnDestroy: false,
      };

      const box = yield* Effect.promise(
        async () => await nativeSandbox(options).create({})
      );

      const record = {
        ...(yield* recordFieldsOf(box.id)),
        dir,
        mount: "Fork",
        removeOnDestroy: true,
        workspace: elsewhere,
        workspaceFolder: yield* onHost(
          folderIdentity(elsewhere).pipe(
            Effect.flatMap(Effect.fromOption),
            Effect.flatMap(Schema.encodeEffect(FolderIdentity))
          )
        ),
      };

      yield* sh(
        `${native.writeRecord('"$1/scratch"', JSON.stringify(record))} && cat "$1/._scratch" > "$2"`,
        [dir, forged]
      );

      const base = box.id.slice(0, box.id.lastIndexOf("/"));

      yield* Effect.promise(async () => {
        await forge(box, forged, `${base}/._${box.id.slice(base.length + 1)}`);
      });

      yield* eventually(
        recordOf(box.id).pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(
              Schema.fromJsonString(Schema.Struct({ mount: Schema.String }))
            )
          )
        ),
        (found) => found.mount === recorded,
        "3 seconds"
      );

      yield* Effect.promise(async () => {
        await nativeSandbox(options).destroy({ id: box.id });
      });

      expect(yield* existing([`${dir}/keep`, box.id])).toStrictEqual([
        `${dir}/keep`,
      ]);
    })
  );
});
