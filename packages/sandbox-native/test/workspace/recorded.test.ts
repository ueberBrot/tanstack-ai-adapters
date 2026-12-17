import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import type { SandboxHandle } from "@tanstack/ai-sandbox";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Scope from "effect/Scope";

import {
  isLinux,
  isSupported,
  native,
  nativeSandbox,
} from "../platform.test-utils.ts";
import type { NativeSandboxOptions } from "../platform.test-utils.ts";
import {
  exFatVolume,
  hostWithCommands,
  onHost,
} from "../sandbox.test-utils.ts";

const sh = async (script: string, args: readonly string[]) =>
  await Effect.runPromise(
    Effect.gen(function* runScript() {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

      return yield* spawner.string(
        ChildProcess.make("/bin/sh", ["-c", script, "sh", ...args])
      );
    }).pipe(Effect.provide(hostWithCommands))
  );

interface World {
  readonly base: string;
  readonly d1: string;
  readonly d2: string;
  readonly root: string;
}

const makeWorld = async () => {
  const root = await onHost(
    Effect.gen(function* makeFolders() {
      const fs = yield* FileSystem.FileSystem;

      return yield* fs.realPath(
        yield* fs.makeTempDirectory({ prefix: "seatbelt-record-" })
      );
    })
  );

  await sh(
    'mkdir "$1/boxes" "$1/d1" "$1/d2" && ln -s . "$1/up" && echo files > "$1/d1/keep"',
    [root]
  );

  return {
    base: `${root}/boxes`,
    d1: `${root}/d1`,
    d2: `${root}/d2`,
    root,
  } satisfies World;
};

const existing = async (paths: readonly string[]) => {
  const listed = await sh(
    'for path in "$@"; do [ -e "$path" ] && echo "$path"; done; :',
    [...paths]
  );

  return listed.split("\n").filter((line) => line !== "");
};

interface Restart {
  readonly change?: string;
  readonly creator: (world: World) => NativeSandboxOptions;
  readonly destroyFirst?: boolean;
  readonly id?: (world: World) => string;
  readonly gone: (world: World, box: SandboxHandle) => readonly string[];
  readonly kept: (world: World, box: SandboxHandle) => readonly string[];
  readonly restart: (world: World, box: SandboxHandle) => NativeSandboxOptions;
}

const afterRestart = async (scenario: Restart) => {
  const world = await makeWorld();

  const box = await nativeSandbox({
    baseDir: world.base,
    ...scenario.creator(world),
  }).create({});

  try {
    await box.fs.write("kept", "the user's files");

    if (scenario.destroyFirst === true) {
      await box.destroy();
    }

    if (scenario.change !== undefined) {
      await sh(scenario.change, [box.id, world.d1]);
    }

    const restarted = nativeSandbox({
      baseDir: world.base,
      ...scenario.restart(world, box),
    });

    const id = scenario.id?.(world) ?? box.id;

    const resumed = await restarted.resume({ id });

    await restarted.destroy({ id });

    const kept = scenario.kept(world, box);
    const gone = scenario.gone(world, box);

    return {
      gone: await existing(gone),
      kept: await existing(kept),
      resumed: resumed !== null,
      wanted: kept,
    };
  } finally {
    await box.destroy().catch(() => null);

    await sh('chmod -R u+rwx "$1"; rm -rf "$1"', [world.root]);
  }
};

const direct = (world: World) => ({
  dir: `${world.root}/up/d1`,
  removeOnDestroy: true,
});

const copyName = "tanstack-sandbox-Copy01";

const keepFile = (world: World) => [`${world.d1}/keep`];

describe.skipIf(!isSupported)(
  "resume() and destroy() by id after a restart decide from the sandbox's record",
  () => {
    it("refuses a clone that keeps its workspace when dir is that workspace, and keeps the workspace", async () => {
      const outcome = await afterRestart({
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
    });

    it.each([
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
    ])(
      "refuses dir with removeOnDestroy for a provider $name, keeps dir and removes the sandbox folder",
      async ({ restart }) => {
        const outcome = await afterRestart({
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
      }
    );

    it.each([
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
    ])(
      "refuses a copy of the sandbox folder $name with the record in it, and removes nothing",
      async ({ change, copy, id }) => {
        const outcome = await afterRestart({
          creator: direct,
          gone: () => [],
          kept: (world, box) => [...copy(world, box), ...keepFile(world)],
          restart: direct,
          ...(id && { id }),
          change,
        });

        expect(outcome).toStrictEqual({
          gone: [],
          kept: outcome.wanted,
          resumed: false,
          wanted: outcome.wanted,
        });
      }
    );

    it("resumes and removes dir with removeOnDestroy when the provider and the folders match the record", async () => {
      const outcome = await afterRestart({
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
    });

    it.each([
      {
        creator: () => ({ removeOnDestroy: true }),
        folder: "the clone workspace",
        path: "$1/workspace",
      },
      { creator: direct, folder: "dir", path: "$2" },
    ])(
      "resumes and removes a sandbox after a command moved the birth time of $folder back, as tar and rsync do on macOS",
      async ({ creator, path }) => {
        const outcome = await afterRestart({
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
      }
    );

    it.each(["", "/"])(
      "removes a dir that is a link, also with %j after it, keeps the folder it leads to, and makes dir again at the next create(), as localProcessSandbox does",
      async (after) => {
        const world = await makeWorld();

        const link = `${world.root}/link`;

        await sh('ln -s "$1" "$2"', [world.d1, link]);

        const provider = nativeSandbox({
          baseDir: world.base,
          dir: `${link}${after}`,
          removeOnDestroy: true,
        });

        try {
          const box = await provider.create({});

          await provider.destroy({ id: box.id });

          await expect(
            existing([link, box.id, ...keepFile(world)])
          ).resolves.toStrictEqual(keepFile(world));

          const next = await provider.create({});

          await next.fs.write("new", "x");

          await expect(existing([`${link}/new`])).resolves.toStrictEqual([
            `${link}/new`,
          ]);

          await next.destroy();
        } finally {
          await sh('rm -rf "$1"', [world.root]);
        }
      }
    );

    it("removes dir and the sandbox folder through the handle that create() returned, also when the record on disk is gone", async () => {
      const world = await makeWorld();

      try {
        const box = await nativeSandbox({
          baseDir: world.base,
          ...direct(world),
        }).create({});

        await sh(native.removeRecord('"$1"'), [box.id]);

        await box.destroy();

        await expect(existing([box.id, world.d1])).resolves.toStrictEqual([]);
      } finally {
        await sh('rm -rf "$1"', [world.root]);
      }
    });
  }
);

describe.skipIf(isLinux || !isSupported)("a sandbox on an exFAT volume", () => {
  const scope = Effect.runSync(Scope.make());

  let mount = "";

  const remount = async () =>
    await sh(
      `device="$(df "$1" | awk 'NR == 2 { print $1 }')" && /sbin/umount -f "$1" && /sbin/mount_exfat -o nobrowse "$device" "$1"`,
      [mount]
    );

  beforeAll(async () => {
    mount = await Effect.runPromise(exFatVolume.pipe(Scope.provide(scope)));
  });

  afterAll(async () => {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  });

  it("keeps the folder that the user made again at the path of dir, which got the device and inode of the old one", async () => {
    const world = await makeWorld();

    const dir = `${mount}/project`;

    const options = { dir, baseDir: world.base, removeOnDestroy: true };

    const identity = async () => await sh('stat -f "%d:%i" "$1"', [dir]);

    const secondOfBirth = async () =>
      await sh('printf %s "$(stat -f %B "$1")"', [dir]);

    try {
      const box = await nativeSandbox(options).create({});

      const before = await identity();

      const born = await secondOfBirth();

      await sh('rmdir "$1"', [dir]);

      await remount();

      await sh(
        'while [ "$(date +%s)" -le "$2" ]; do sleep 0.05; done; mkdir "$1" && echo mine > "$1/new-work"',
        [dir, born]
      );

      await expect(identity()).resolves.toBe(before);

      const later = nativeSandbox(options);

      await expect(later.resume({ id: box.id })).resolves.toBeNull();

      await later.destroy({ id: box.id });

      await expect(
        existing([box.id, `${dir}/new-work`])
      ).resolves.toStrictEqual([`${dir}/new-work`]);
    } finally {
      await sh('rm -rf "$1"', [world.root]);
    }
  });

  it("resumes and removes dir after a remount that changed nothing", async () => {
    const world = await makeWorld();

    const dir = `${mount}/kept`;

    const options = { dir, baseDir: world.base, removeOnDestroy: true };

    try {
      const box = await nativeSandbox(options).create({});

      await remount();

      const later = nativeSandbox(options);

      await expect(later.resume({ id: box.id })).resolves.not.toBeNull();

      await later.destroy({ id: box.id });

      await expect(existing([box.id, dir])).resolves.toStrictEqual([]);
    } finally {
      await sh('rm -rf "$1"', [world.root]);
    }
  });

  it("is not resumed, because a command could write the ._ file that holds its record there", async () => {
    const options = {
      baseDir: `${mount}/boxes`,
      removeOnDestroy: false,
    };

    const box = await nativeSandbox(options).create({});

    await box.destroy();

    await expect(
      nativeSandbox(options).resume({ id: box.id })
    ).resolves.toBeNull();
  });
});
