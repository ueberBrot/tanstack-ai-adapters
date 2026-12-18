import { describe, expect, it } from "@effect/vitest";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { watcher } from "../../src/bubblewrap/watcher.ts";
import { isLinux } from "../platform.test-utils.ts";
import { runtimes } from "../runtimes.test-utils.ts";
import { hostWithCommands } from "../sandbox.test-utils.ts";

const decodeLine = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(Schema.String))
);

const ready = "ready";

const watchWith = Effect.fnUntraced(function* startWatcher(
  [program, ...args]: readonly [string, ...string[]],
  folder: string
) {
  const paths = yield* Queue.unbounded<string, Cause.Done>();

  const handle = yield* ChildProcess.make(
    program,
    [...args, "-e", watcher, folder],
    { stdin: "ignore" }
  );

  yield* handle.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.map((line) => decodeLine(line)[1] ?? ready),
    Stream.orDie,
    Stream.runIntoQueue(paths),
    Effect.forkScoped
  );

  const until = Effect.fnUntraced(function* untilReported(
    ...expected: readonly string[]
  ) {
    const missing = new Set(expected);
    const seen: string[] = [];

    while (missing.size > 0) {
      const path = yield* Queue.take(paths);

      seen.push(path);

      missing.delete(path);
    }

    return seen;
  });

  return {
    error: Stream.mkString(Stream.decodeText(handle.stderr)),
    pid: handle.pid,
    until,
  };
});

const Place = Schema.Array(Schema.Literals(["a", "b"])).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(3)
);

const Change = Schema.Union([
  Schema.Tuple([
    Schema.Literals(["close", "link", "makeFolder", "open", "remove", "write"]),
    Place,
  ]),
  Schema.Tuple([Schema.Literal("move"), Place, Place]),
  Schema.Tuple([Schema.Literal("settle")]),
]);

const Trees = Schema.Array(
  Schema.Tuple([
    Schema.Array(Change).check(Schema.isMaxLength(6)),
    Schema.Array(Change).check(Schema.isMaxLength(12)),
  ])
).check(Schema.isMinLength(4), Schema.isMaxLength(12));

const commands = {
  close: "chmod 000",
  link: "ln -sT a",
  makeFolder: "mkdir -p",
  move: "mv -T",
  open: "chmod 755",
  remove: "rm -rf",
  settle: "sleep 0.03",
  write: "touch",
};

type Changes = readonly (typeof Change)["Type"][];

const scriptOf = (trees: readonly Changes[]) =>
  [
    ...trees.flatMap((changes, tree) => [
      `( mkdir -p "$1/${tree}" && cd "$1/${tree}" || exit`,
      ...changes.map(([kind, ...places]) =>
        [commands[kind], ...places.map((place) => place.join("/"))].join(" ")
      ),
      ") 2>/dev/null &",
    ]),
    "wait",
  ].join("\n");

const lastFiles = [
  'cd "$1" && chmod -R u+rwx . &&',
  "find . -type d -exec sh -c 'for at; do touch \"$at/last\"; done' sh {} + &&",
  "find . -type d -printf '%P/last\\n'",
].join(" ");

const run = (script: string, folder: string) =>
  ChildProcessSpawner.ChildProcessSpawner.use((spawner) =>
    spawner.lines(
      ChildProcess.make("/bin/sh", ["-c", script, "sh", folder], {
        stdin: "ignore",
      })
    )
  );

const inotifyLimits = (limit: string, value: number, command: string) =>
  [
    "sudo",
    "-n",
    "unshare",
    "--user",
    "--map-root-user",
    "/bin/sh",
    "-c",
    `echo ${value} > /proc/sys/user/${limit} && exec timeout 4 "$0" "$@"`,
    command,
  ] as const;

const succeeds = async (
  ...[program, ...args]: readonly [string, ...string[]]
) =>
  isLinux &&
  (await Effect.runPromise(
    ChildProcessSpawner.ChildProcessSpawner.pipe(
      Effect.flatMap((spawner) =>
        spawner.exitCode(ChildProcess.make(program, args))
      ),
      Effect.map((code) => code === 0),
      Effect.orElseSucceed(() => false),
      Effect.provide(hostWithCommands)
    )
  ));

const canLimitInotify = await succeeds(
  "sudo",
  "-n",
  "unshare",
  "--user",
  "--map-root-user",
  "true"
);

const canMountExt4 = await succeeds("sudo", "-n", "mkfs.ext4", "-V");

const withoutBirthTimes = Effect.gen(function* mountExt4() {
  const fs = yield* FileSystem.FileSystem;
  const folder = yield* fs.makeTempDirectoryScoped();

  yield* Effect.acquireRelease(
    run(
      [
        'cd "$1" && truncate -s 4M image &&',
        "sudo -n mkfs.ext4 -F -q -I 128 -N 128 image &&",
        "mkdir mounted && sudo -n mount -o loop image mounted &&",
        'sudo -n chown "$(id -u)" mounted && mkdir mounted/watched',
      ].join(" "),
      folder
    ),
    () => Effect.ignore(run('sudo -n umount "$1/mounted"', folder))
  );

  return `${folder}/mounted/watched`;
});

const fillInodes =
  'mkdir "$1/../fill" && i=0 && while touch "$1/../fill/$i" 2>/dev/null; do i=$((i + 1)); done';

const runTest = async <A, E>(
  program: Effect.Effect<
    A,
    E,
    | ChildProcessSpawner.ChildProcessSpawner
    | FileSystem.FileSystem
    | Scope.Scope
  >
) =>
  await Effect.runPromise(
    program.pipe(Effect.scoped, Effect.provide(hostWithCommands))
  );

describe.skipIf(!isLinux).each(runtimes)(
  "the watcher of a folder, run by $name",
  ({ command, name }) => {
    it.live.prop(
      "reports a new file in every folder, whatever happened to the folders before and after it started",
      [Trees],
      ([trees]) =>
        Effect.gen(function* changeFolders() {
          const fs = yield* FileSystem.FileSystem;

          const folder = yield* fs.makeTempDirectoryScoped();

          yield* run(scriptOf(trees.map(([before]) => before)), folder);

          const { until } = yield* watchWith([command], folder);

          yield* until(ready);

          yield* run(scriptOf(trees.map(([, after]) => after)), folder);

          const files = yield* run(lastFiles, folder);

          yield* until(...files.map((file) => file.replace(/^\//u, "")));
        }).pipe(
          Effect.scoped,
          Effect.timeout("2 seconds"),
          Effect.provide(hostWithCommands)
        ),
      { arbitrary: { runs: 10 } }
    );

    it("reports a folder as itself, not as an entry of itself, also when it has an entry of that name", async () => {
      const seen = await runTest(
        Effect.gen(function* changeFolder() {
          const fs = yield* FileSystem.FileSystem;
          const folder = yield* fs.makeTempDirectoryScoped();

          yield* fs.makeDirectory(`${folder}/same`);

          yield* fs.makeDirectory(`${folder}/other/other`, {
            recursive: true,
          });

          const { until } = yield* watchWith([command], folder);

          yield* until(ready);

          yield* run(
            'cd "$1" && chmod 700 same && rmdir same other/other',
            folder
          );

          const changed = yield* until("same", "other/other");

          yield* run('touch "$1/end"', folder);

          return [...changed, ...(yield* until("end"))];
        })
      );

      expect(new Set(seen)).toStrictEqual(
        new Set(["same", "other/other", "end"])
      );
    });

    it("follows more folders than it may open files at once", async () => {
      const seen = await runTest(
        Effect.gen(function* manyFolders() {
          const fs = yield* FileSystem.FileSystem;
          const folder = yield* fs.makeTempDirectoryScoped();

          yield* run(
            'cd "$1" && for i in $(seq 256); do mkdir "f$i"; done',
            folder
          );

          const { until } = yield* watchWith(
            ["/bin/sh", "-c", 'ulimit -n 128 && exec "$0" "$@"', command],
            folder
          );

          yield* until(ready);

          yield* run('touch "$1/f1/file" "$1/f256/file"', folder);

          return yield* until("f1/file", "f256/file");
        })
      );

      expect(seen).toContain("f256/file");
    });

    it("follows a new folder 5000 levels deep", async () => {
      const depth = 5000;

      const seen = await runTest(
        Effect.gen(function* deepFolders() {
          const fs = yield* FileSystem.FileSystem;
          const folder = yield* fs.makeTempDirectoryScoped();

          yield* Effect.addFinalizer(() =>
            Effect.ignore(run('rm -rf "$1/d"', folder))
          );

          const { until } = yield* watchWith([command], folder);

          yield* until(ready);

          yield* run(
            `cd "$1" && perl -e 'for (1..${depth}) { mkdir "d" or die $!; chdir "d" or die $! } open my $file, ">", "file" or die $!'`,
            folder
          );

          yield* until(`${"d/".repeat(depth)}file`);

          yield* run('touch "$1/end"', folder);

          return yield* until("end");
        })
      );

      expect(seen).toContain("end");
    });

    it("reports a file in a folder that it could not look at when the folder appeared", async () => {
      const seen = await runTest(
        Effect.gen(function* appearInClosedFolder() {
          const fs = yield* FileSystem.FileSystem;
          const folder = yield* fs.makeTempDirectoryScoped();

          yield* fs.makeDirectory(`${folder}/parent`);

          const { pid, until } = yield* watchWith([command], folder);

          yield* until(ready);

          process.kill(pid, "SIGSTOP");

          yield* run('cd "$1" && mkdir parent/new && chmod 000 parent', folder);

          process.kill(pid, "SIGCONT");

          yield* until("parent");

          yield* run(
            'cd "$1" && chmod 755 parent && touch parent/new/file',
            folder
          );

          return yield* until("parent/new/file");
        })
      );

      expect(seen).toContain("parent/new/file");
    });

    it("reports no path outside the folder when a command swaps the folder of a new folder for a link to /", async () => {
      const seen = await runTest(
        Effect.gen(function* swapForLink() {
          const fs = yield* FileSystem.FileSystem;
          const folder = yield* fs.makeTempDirectoryScoped();

          yield* fs.makeDirectory(`${folder}/a`);

          const { pid, until } = yield* watchWith([command], folder);

          yield* until(ready);

          process.kill(pid, "SIGSTOP");

          yield* run(
            'cd "$1" && mkdir a/usr && mv -T a a.old && ln -sT / a',
            folder
          );

          process.kill(pid, "SIGCONT");

          yield* run('touch "$1/end"', folder);

          return yield* until("end");
        })
      );

      expect(
        seen
          .flatMap((path) => path.split("/"))
          .filter((part) => !["a", "a.old", "end", "usr"].includes(part))
      ).toStrictEqual([]);
    });

    it.skipIf(name === "Bun")(
      "reports an entry named like its folder that is gone again before the event comes, on Node.js",
      async () => {
        const seen = await runTest(
          Effect.gen(function* shortLivedNamesake() {
            const fs = yield* FileSystem.FileSystem;
            const folder = yield* fs.makeTempDirectoryScoped();

            yield* fs.makeDirectory(`${folder}/out`);

            const { pid, until } = yield* watchWith([command], folder);

            yield* until(ready);

            process.kill(pid, "SIGSTOP");

            yield* run('cd "$1" && touch out/out && rm out/out', folder);

            process.kill(pid, "SIGCONT");

            yield* run('touch "$1/end"', folder);

            return yield* until("end");
          })
        );

        expect(seen).toContain("out/out");
      }
    );

    it("goes on when it cannot read its folder for a moment", async () => {
      const seen = await runTest(
        Effect.gen(function* closeRoot() {
          const fs = yield* FileSystem.FileSystem;
          const folder = yield* fs.makeTempDirectoryScoped();

          const { pid, until } = yield* watchWith([command], folder);

          yield* until(ready);

          process.kill(pid, "SIGSTOP");

          yield* run('chmod 311 "$1" && mkdir "$1/new"', folder);

          process.kill(pid, "SIGCONT");

          yield* until("new");

          yield* run('chmod 755 "$1" && touch "$1/end"', folder);

          return yield* until("end");
        })
      );

      expect(seen).toContain("end");
    });

    it("follows a folder made while it could not read its own folder", async () => {
      const seen = await runTest(
        Effect.gen(function* makeInClosedRoot() {
          const fs = yield* FileSystem.FileSystem;
          const folder = yield* fs.makeTempDirectoryScoped();

          const { until } = yield* watchWith([command], folder);

          yield* until(ready);

          yield* run('chmod 311 "$1" && mkdir "$1/new"', folder);

          yield* until("new");

          yield* run('chmod 755 "$1" && touch "$1/new/file"', folder);

          return yield* until("new/file");
        })
      );

      expect(seen).toContain("new/file");
    });

    it.each([
      { blocked: '"$1"', name: "its own folder" },
      { blocked: '"$1/a"', name: "a folder above" },
    ])(
      "keeps following a folder when $name cannot be read for a moment",
      async ({ blocked }) => {
        const seen = await runTest(
          Effect.gen(function* blockParent() {
            const fs = yield* FileSystem.FileSystem;
            const folder = yield* fs.makeTempDirectoryScoped();

            yield* fs.makeDirectory(`${folder}/a/b/c`, { recursive: true });

            const { pid, until } = yield* watchWith([command], folder);

            yield* until(ready);

            const others = Array.from({ length: 40 }, (_, at) => `f${at}`);

            yield* run(`cd "$1" && mkdir ${others.join(" ")}`, folder);

            yield* until(...others);

            process.kill(pid, "SIGSTOP");

            yield* run(`touch "$1/a/b/c" && chmod 000 ${blocked}`, folder);

            process.kill(pid, "SIGCONT");

            yield* until("a/b/c");

            yield* run(`chmod 755 ${blocked} && touch "$1/a/b/c/file"`, folder);

            return yield* until("a/b/c/file");
          })
        );

        expect(seen).toContain("a/b/c/file");
      }
    );

    it.skipIf(!canMountExt4)(
      "follows a folder made again with the same inode on a file system without birth times",
      async () => {
        const { inodes, seen } = await runTest(
          Effect.gen(function* reuseInode() {
            const folder = yield* withoutBirthTimes;

            yield* run('mkdir "$1/a"', folder);

            const { pid, until } = yield* watchWith([command], folder);

            yield* until(ready);

            const others = Array.from({ length: 40 }, (_, at) => `f${at}`);

            yield* run(`cd "$1" && mkdir ${others.join(" ")}`, folder);

            yield* until(...others);

            yield* run(fillInodes, folder);

            process.kill(pid, "SIGSTOP");

            const reused = yield* run(
              'cd "$1" && stat -c %i a && rm -rf a && mkdir a && stat -c %i a',
              folder
            );

            process.kill(pid, "SIGCONT");

            yield* run('rm "$1/../fill/0" && touch "$1/a/file"', folder);

            return { inodes: new Set(reused), seen: yield* until("a/file") };
          })
        );

        expect({ inodes: inodes.size, last: seen.at(-1) }).toStrictEqual({
          inodes: 1,
          last: "a/file",
        });
      }
    );

    it.skipIf(!canMountExt4 || name !== "Bun")(
      "goes on after a change of its folder's attributes on a file system without birth times, on Bun",
      async () => {
        const seen = await runTest(
          Effect.gen(function* changeRoot() {
            const folder = yield* withoutBirthTimes;

            const { until } = yield* watchWith([command], folder);

            yield* until(ready);

            yield* run('chmod 700 "$1" && touch "$1"', folder);

            yield* run('touch "$1/end"', folder);

            return yield* until("end");
          })
        );

        expect(seen).toContain("end");
      }
    );

    it.skipIf(!canMountExt4)(
      "ends when its folder is made again with the same inode on a file system without birth times",
      async () => {
        const { error, inodes } = await runTest(
          Effect.gen(function* reuseRootInode() {
            const folder = yield* withoutBirthTimes;

            const watching = yield* watchWith([command], folder);

            yield* watching.until(ready);

            yield* run(fillInodes, folder);

            const reused = yield* run(
              'stat -c %i "$1" && rm -rf "$1" && mkdir "$1" && stat -c %i "$1"',
              folder
            );

            return { error: yield* watching.error, inodes: new Set(reused) };
          })
        );

        expect({ error, inodes: inodes.size }).toStrictEqual({
          error: "the folder is gone",
          inodes: 1,
        });
      }
    );

    it.skipIf(!canLimitInotify).each([
      { limit: "max_inotify_instances", text: "EMFILE", value: 0 },
      { limit: "max_inotify_watches", text: "ENOSPC", value: 1 },
    ])(
      "ends with $text before it is ready when the system refuses to watch one of the folders",
      async ({ limit, text, value }) => {
        const error = await runTest(
          Effect.gen(function* watchTwoFolders() {
            const fs = yield* FileSystem.FileSystem;
            const folder = yield* fs.makeTempDirectoryScoped();

            yield* run('mkdir "$1/folder" && chmod 755 "$1"', folder);

            const watching = yield* watchWith(
              inotifyLimits(limit, value, command),
              folder
            );

            yield* Effect.flip(watching.until(ready));

            return yield* watching.error;
          })
        );

        expect(error).toContain(text);
      }
    );

    it.skipIf(!canLimitInotify)(
      "ends with ENOSPC when the system refuses to watch a folder that appears later",
      async () => {
        const error = await runTest(
          Effect.gen(function* watchNewFolder() {
            const fs = yield* FileSystem.FileSystem;
            const folder = yield* fs.makeTempDirectoryScoped();

            yield* run('chmod 755 "$1"', folder);

            const watching = yield* watchWith(
              inotifyLimits("max_inotify_watches", 1, command),
              folder
            );

            yield* watching.until(ready);

            yield* fs.makeDirectory(`${folder}/folder`);

            return yield* watching.error;
          })
        );

        expect(error).toContain("ENOSPC");
      }
    );
  }
);
