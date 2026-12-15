import { describe, expect, it } from "@effect/vitest";
import type { SandboxHandle } from "@tanstack/ai-sandbox";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Result from "effect/Result";

import { decodeOptions } from "../../src/sandbox/options.ts";
import { removeRecorded } from "../../src/sandbox/record.ts";
import { startRuntime } from "../../src/sandbox/runtime.ts";
import { seatbeltSandbox } from "../../src/Seatbelt.ts";
import * as SeatbeltPlatform from "../../src/seatbelt/platform.ts";
import type { SeatbeltSandboxOptions } from "../../src/seatbelt/SeatbeltOptions.ts";
import { hostWithCommands, onHost } from "../seatbelt.test-utils.ts";

const onMacos = process.platform === "darwin";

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
  readonly creator: (world: World) => SeatbeltSandboxOptions;
  readonly destroyFirst?: boolean;
  readonly id?: (world: World) => string;
  readonly gone: (world: World, box: SandboxHandle) => readonly string[];
  readonly kept: (world: World, box: SandboxHandle) => readonly string[];
  readonly restart: (
    world: World,
    box: SandboxHandle
  ) => SeatbeltSandboxOptions;
}

const afterRestart = async (scenario: Restart) => {
  const world = await makeWorld();

  const box = await seatbeltSandbox({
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

    const restarted = seatbeltSandbox({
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

const copyName = "tanstack-seatbelt-Copy01";

const keepFile = (world: World) => [`${world.d1}/keep`];

describe.skipIf(!onMacos)(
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

    it("keeps dir that the user removed and made again, also when the file system gives it the old inode", async () => {
      const world = await makeWorld();

      const options = { baseDir: world.base, ...direct(world) };

      const box = await seatbeltSandbox(options).create({});

      try {
        await startRuntime(SeatbeltPlatform.layer).run(
          Effect.gen(function* destroyAfterRecreate() {
            const fs = yield* FileSystem.FileSystem;
            const { ino } = yield* fs.lstat(world.d1);

            yield* fs.remove(world.d1, { recursive: true });

            yield* fs.makeDirectory(world.d1);

            yield* fs.writeFileString(`${world.d1}/other`, "theirs");

            yield* removeRecorded(
              Result.getOrThrow(decodeOptions(options)),
              () => Effect.succeed(world.base),
              Option.none(),
              box.id
            ).pipe(
              Effect.provideService(FileSystem.FileSystem, {
                ...fs,
                lstat: (path) =>
                  fs
                    .lstat(path)
                    .pipe(
                      Effect.map((info) =>
                        path === world.d1 ? { ...info, ino } : info
                      )
                    ),
              })
            );
          })
        );

        await expect(
          existing([box.id, `${world.d1}/other`])
        ).resolves.toStrictEqual([`${world.d1}/other`]);
      } finally {
        await box.destroy().catch(() => null);

        await sh('chmod -R u+rwx "$1"; rm -rf "$1"', [world.root]);
      }
    });
  }
);
