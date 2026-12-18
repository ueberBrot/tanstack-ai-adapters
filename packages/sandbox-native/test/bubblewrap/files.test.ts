import { describe, expect, it, vi } from "@effect/vitest";
import { watchWorkspace } from "@tanstack/ai-sandbox";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as UserDirectories from "effect/persistence/UserDirectories";
import * as Predicate from "effect/Predicate";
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

const pause = Effect.fnUntraced(function* pause(milliseconds: number) {
  yield* Effect.sleep(milliseconds);
});

interface Disturbance {
  readonly beforeRead?: (path: string) => string | undefined;
  readonly beforeSpawn?: (folder: string) => string;
  readonly cwd?: string;
  readonly secret: string;
}

const existsWhile = Effect.fnUntraced(
  function* existsWhile({
    beforeRead = () => {},
    beforeSpawn,
    cwd = "/",
    secret,
  }: Disturbance) {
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
  },
  Effect.scoped,
  Effect.provide(UserDirectories.layer),
  Effect.provide(hostWithCommands)
);

describe.skipIf(!isLinux)("sandbox.fs of bubblewrapSandbox()", () => {
  it.live(
    "makes a folder that exists already with the mode of a covered stand-in, but is none",
    Effect.fnUntraced(function* makesAFolderThat() {
      const dir = yield* visibleFolder;

      yield* sh('mkdir -m 1555 "$1/shared"', [dir]);

      const box = yield* sandboxOf({ dir });

      yield* Effect.promise(async () => {
        await expect(box.fs.mkdir("shared")).resolves.toBeUndefined();
      });
    })
  );

  it.live(
    "leaves TanStack's watchWorkspace quiet once a command ended whose rules deny a missing path, also when sandbox.fs reads",
    Effect.fnUntraced(function* leavesTanstackSWatchworkspace() {
      const dir = yield* visibleFolder;

      const box = yield* sandboxOf({
        dir,
        filesystem: { denyWrite: [".envrc"] },
        secrets: { deny: { files: [`${dir}/secret/key`] } },
      });

      const raw: string[] = [];
      const events: string[] = [];

      const fs: typeof box.fs = {
        ...box.fs,
        watch: async (path, onEvent) => {
          const watched = await box.fs.watch?.(path, (event) => {
            raw.push(event.path);

            onEvent(event);
          });

          return { stop: async () => await watched?.stop() };
        },
      };

      const watching = yield* Effect.promise(
        async () =>
          await watchWorkspace(
            { ...box, fs },
            {
              onEvent: ({ path, type }) => {
                events.push(`${type} ${path}`);
              },
              root: "/workspace",
            }
          )
      );

      yield* Effect.promise(async () => {
        await box.process.exec("echo text > file");
      });

      yield* Effect.promise(async () => {
        await expect.poll(() => events).toContain("create /workspace/file");
      });

      yield* pause(500);

      const before = { events: events.length, raw: raw.length };

      yield* Effect.promise(async () => {
        await Promise.all([
          box.fs.exists(".envrc"),
          box.fs.list("."),
          box.fs.lstat?.("file"),
          box.fs.read("file"),
          box.fs.watch?.("file", () => {}),
        ]);
      });

      yield* pause(700);

      expect({ events: events.length, raw: raw.length }).toStrictEqual(before);

      yield* Effect.promise(async () => {
        await watching.stop();
      });

      expect(yield* sh('ls -A "$1"', [dir])).toBe("file\n");
    })
  );

  it.live.each([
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
    Effect.fnUntraced(function* reportsEventsOfEvery({ act }) {
      const box = yield* sandboxOf({});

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

      yield* Effect.promise(async () => {
        await box.process.exec("mkdir folder src; touch notes.txt src/a.ts");
      });

      const watching = yield* Effect.promise(async () => await watch());

      yield* Effect.promise(async () => {
        await box.process.exec(act);
      });

      yield* Effect.promise(async () => {
        await changesSeen("the watcher saw the command");
      });

      yield* Effect.promise(async () => {
        await watching?.stop();
      });

      yield* Effect.promise(async () => {
        await watch();
      });

      yield* Effect.promise(async () => {
        await changesSeen("the watcher started after the command");
      });
    })
  );

  it.live(
    "logs a warning when the workspace itself goes while fs.watch runs",
    Effect.fnUntraced(function* logsAWarningWhen() {
      const dir = yield* visibleFolder;

      const box = yield* sandboxOf({ dir });

      const log = vi.spyOn(console, "log");

      try {
        yield* Effect.promise(async () => {
          await box.fs.watch?.(".", () => {});
        });

        yield* sh('rm -r "$1"; mkdir "$1"', [dir]);

        yield* Effect.promise(async () => {
          await expect
            .poll(() => log.mock.calls.flat().map(String).join("\n"))
            .toContain(`fs.watch of ${JSON.stringify(dir)}`);
        });
      } finally {
        log.mockRestore();
      }
    })
  );

  it.live(
    "logs a warning when the process of fs.watch was killed, and reports events again after the next fs.watch",
    Effect.fnUntraced(function* logsAWarningWhen() {
      const dir = yield* visibleFolder;

      const box = yield* sandboxOf({ dir });

      const log = vi.spyOn(console, "log");
      const events: string[] = [];

      try {
        yield* Effect.promise(async () => {
          await box.fs.watch?.(".", () => {});
        });

        yield* sh('pkill -KILL -f "[s]ay.*$1"', [dir]);

        yield* Effect.promise(async () => {
          await expect
            .poll(() => log.mock.calls.flat().map(String).join("\n"))
            .toContain(`fs.watch of ${JSON.stringify(dir)}`);
        });

        yield* Effect.promise(async () => {
          await box.fs.watch?.(".", ({ path }) => {
            events.push(path);
          });
        });

        yield* Effect.promise(async () => {
          await box.fs.write("seen.txt", "");
        });

        yield* Effect.promise(async () => {
          await expect.poll(() => events).toContain("./seen.txt");
        });
      } finally {
        log.mockRestore();
      }
    })
  );

  it.live(
    "starts a call again when a denied file vanished after the rules were read",
    Effect.fnUntraced(function* startsACallAgain() {
      expect(
        yield* existsWhile({
          beforeSpawn: (folder) => `${folder}/secret`,
          secret: "secret",
        })
      ).toMatchObject({ exitCode: 0, stderr: "" });
    })
  );

  it.live(
    "starts a call again when the stand-in folder of a command vanished while the rules were read",
    Effect.fnUntraced(function* startsACallAgain() {
      expect(
        yield* existsWhile({
          beforeRead: (path) => (path.endsWith("/stand-in") ? path : undefined),
          secret: "stand-in/key",
        })
      ).toMatchObject({ exitCode: 0, stderr: "" });
    })
  );

  it.live(
    "rejects a call when bubblewrap cannot start, instead of calling the file missing",
    Effect.fnUntraced(function* rejectsACallWhen() {
      const exit = yield* Effect.exit(
        existsWhile({ cwd: "/missing", secret: "secret" })
      );

      const failure = Exit.isFailure(exit)
        ? Cause.squash(exit.cause)
        : undefined;

      expect(
        Predicate.hasProperty(failure, "message") ? String(failure.message) : ""
      ).toContain("Can't chdir to /missing");
    })
  );
});
