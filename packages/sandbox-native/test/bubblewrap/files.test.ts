import { describe, expect, it, vi } from "@effect/vitest";
import { watchWorkspace } from "@tanstack/ai-sandbox";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as UserDirectories from "effect/persistence/UserDirectories";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as BubblewrapPlatform from "../../src/bubblewrap/platform.ts";
import { fileCommandRunner } from "../../src/platform/fileCommand.ts";
import { Platform } from "../../src/platform/platform.ts";
import { isLinux } from "../platform.test-utils.ts";
import { hostWithCommands } from "../sandbox.test-utils.ts";
import {
  makeVisibleFolder,
  sandboxOf,
  sh,
  visibleFolder,
} from "./linux.test-utils.ts";

const pause = async (milliseconds: number) => {
  await Effect.runPromise(Effect.sleep(milliseconds));
};

interface Disturbance {
  readonly beforeRead?: (path: string) => string | undefined;
  readonly beforeSpawn?: (folder: string) => string;
  readonly cwd?: string;
  readonly secret: string;
}

const existsWhile = async ({
  beforeRead = () => {},
  beforeSpawn,
  cwd = "/",
  secret,
}: Disturbance) =>
  await Effect.runPromise(
    Effect.gen(function* lookForFile() {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const folder = yield* fs.realPath(yield* makeVisibleFolder);

      yield* fs.writeFileString(`${folder}/file`, "text");

      yield* fs.writeFileString(`${folder}/secret`, "KEY");

      yield* fs.makeDirectory(`${folder}/stand-in/tanstack-sandbox-hold-1`, {
        recursive: true,
      });

      const removed = new Set<string>();

      const removeOnce = (path: string | undefined) => {
        if (path === undefined || removed.has(path)) {
          return Effect.void;
        }

        removed.add(path);

        return fs.remove(path, { recursive: true });
      };

      return yield* Platform.pipe(
        Effect.flatMap(({ fileCommand }) =>
          fileCommandRunner(
            fileCommand({
              folders: [folder],
              waypoints: [],
              pinned: [folder],
              unreadable: [`${folder}/${secret}`],
            }),
            cwd
          )(["test", "-e", `${folder}/file`])
        ),
        Effect.provide(BubblewrapPlatform.layer),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readDirectory: (path, options) =>
            removeOnce(beforeRead(path)).pipe(
              Effect.andThen(fs.readDirectory(path, options))
            ),
        }),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, {
          ...spawner,
          spawn: (command) =>
            removeOnce(beforeSpawn?.(folder)).pipe(
              Effect.andThen(spawner.spawn(command))
            ),
        })
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(UserDirectories.layer),
      Effect.provide(hostWithCommands)
    )
  );

describe.skipIf(!isLinux)("sandbox.fs of bubblewrapSandbox()", () => {
  it("makes a folder that exists already with the mode of a covered stand-in, but is none", async () => {
    const dir = await visibleFolder();

    await sh('mkdir -m 1555 "$1/shared"', [dir]);

    const box = await sandboxOf({ dir });

    await expect(box.fs.mkdir("shared")).resolves.toBeUndefined();
  });

  it("leaves TanStack's watchWorkspace quiet once a command ended whose rules deny a missing path, also when sandbox.fs reads", async () => {
    const dir = await visibleFolder();

    const box = await sandboxOf({
      dir,
      filesystem: { denyWrite: [".envrc"] },
      secrets: { deny: { files: [`${dir}/secret/key`] } },
    });

    const raw: string[] = [];
    const events: string[] = [];

    const watching = await watchWorkspace(
      {
        ...box,
        fs: {
          ...box.fs,
          watch: async (path, onEvent) => {
            const watched = await box.fs.watch?.(path, (event) => {
              raw.push(event.path);

              onEvent(event);
            });

            return { stop: async () => await watched?.stop() };
          },
        },
      },
      {
        onEvent: ({ path, type }) => {
          events.push(`${type} ${path}`);
        },
        root: "/workspace",
      }
    );

    await box.process.exec("echo text > file");

    await expect.poll(() => events).toContain("create /workspace/file");

    await pause(500);

    const before = { events: events.length, raw: raw.length };

    await Promise.all([
      box.fs.exists(".envrc"),
      box.fs.list("."),
      box.fs.lstat?.("file"),
      box.fs.read("file"),
      box.fs.watch?.("file", () => {}),
    ]);

    await pause(700);

    expect({ events: events.length, raw: raw.length }).toStrictEqual(before);

    await watching.stop();

    await expect(sh('ls -A "$1"', [dir])).resolves.toBe("file\n");
  });

  it.each([
    {
      act: `perl -e 'open(F, ">", "folder/new"); unlink "folder/new"; rmdir "folder"; open(F, ">", "folder")'`,
      name: "replaces a folder with a file",
    },
    { act: "ln -s loop loop", name: "makes a link to itself" },
    {
      act: "mkdir closed; chmod 000 closed",
      name: "makes a folder that nobody can open",
    },
  ])(
    "reports events of every other entry through fs.watch before and after a command $name",
    async ({ act }) => {
      const box = await sandboxOf({});

      const events: string[] = [];

      const changesSeen = async (text: string) => {
        events.length = 0;

        await box.fs.write("notes.txt", text);

        await box.fs.write("src/a.ts", text);

        await expect
          .poll(() => events)
          .toStrictEqual(expect.arrayContaining(["./notes.txt", "./src/a.ts"]));
      };

      const watch = async () =>
        await box.fs.watch?.(".", ({ path }) => {
          events.push(path);
        });

      await box.process.exec("mkdir folder src; touch notes.txt src/a.ts");

      const watching = await watch();

      await box.process.exec(act);

      await changesSeen("the watcher saw the command");

      await watching?.stop();

      await watch();

      await changesSeen("the watcher started after the command");
    }
  );

  it("logs a warning when the workspace itself goes while fs.watch runs", async () => {
    const dir = await visibleFolder();

    const box = await sandboxOf({ dir });

    const log = vi.spyOn(console, "log");

    try {
      await box.fs.watch?.(".", () => {});

      await sh('rm -r "$1"; mkdir "$1"', [dir]);

      await expect
        .poll(() => log.mock.calls.flat().map(String).join("\n"))
        .toContain(`fs.watch of ${JSON.stringify(dir)}`);
    } finally {
      log.mockRestore();
    }
  });

  it("logs a warning when the process of fs.watch was killed, and reports events again after the next fs.watch", async () => {
    const dir = await visibleFolder();

    const box = await sandboxOf({ dir });

    const log = vi.spyOn(console, "log");
    const events: string[] = [];

    try {
      await box.fs.watch?.(".", () => {});

      await sh('pkill -KILL -f "[s]ay.*$1"', [dir]);

      await expect
        .poll(() => log.mock.calls.flat().map(String).join("\n"))
        .toContain(`fs.watch of ${JSON.stringify(dir)}`);

      await box.fs.watch?.(".", ({ path }) => {
        events.push(path);
      });

      await box.fs.write("seen.txt", "");

      await expect.poll(() => events).toContain("./seen.txt");
    } finally {
      log.mockRestore();
    }
  });

  it("starts a call again when a denied file vanished after the rules were read", async () => {
    await expect(
      existsWhile({
        beforeSpawn: (folder) => `${folder}/secret`,
        secret: "secret",
      })
    ).resolves.toMatchObject({ exitCode: 0, stderr: "" });
  });

  it("starts a call again when the stand-in folder of a command vanished while the rules were read", async () => {
    await expect(
      existsWhile({
        beforeRead: (path) => (path.endsWith("/stand-in") ? path : undefined),
        secret: "stand-in/key",
      })
    ).resolves.toMatchObject({ exitCode: 0, stderr: "" });
  });

  it("rejects a call when bubblewrap cannot start, instead of calling the file missing", async () => {
    await expect(
      existsWhile({ cwd: "/missing", secret: "secret" })
    ).rejects.toThrow("Can't chdir to /missing");
  });
});
