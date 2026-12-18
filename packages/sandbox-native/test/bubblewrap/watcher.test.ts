import { afterAll, describe, expect, it } from "@effect/vitest";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { createCoverageTracker, createTrace } from "vitest-spock";
import { runSpockTrace } from "vitest-spock/node";

import { keptOpen, watcher } from "../../src/bubblewrap/watcher.ts";
import { isLinux } from "../platform.test-utils.ts";
import { runtimes } from "../runtimes.test-utils.ts";
import { hostWithCommands } from "../sandbox.test-utils.ts";

const decodeLine = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(Schema.String))
);

const ready = "ready";

const watchWith = Effect.fnUntraced(function* startWatcher(
  [program, ...args]: readonly [string, ...string[]],
  folder: string,
  kept = keptOpen
) {
  const lines = yield* Queue.unbounded<readonly string[], Cause.Done>();

  const handle = yield* ChildProcess.make(
    program,
    [...args, "-e", watcher, folder, String(kept)],
    { stdin: "ignore" }
  );

  yield* handle.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.map((line) => decodeLine(line)),
    Stream.orDie,
    Stream.runIntoQueue(lines),
    Effect.forkScoped
  );

  const events: string[] = [];

  const until = Effect.fnUntraced(function* untilReported(
    ...expected: readonly string[]
  ) {
    const missing = new Set(expected);
    const seen: string[] = [];

    while (missing.size > 0) {
      const [type, path = ready] = yield* Queue.take(lines);

      events.push([type, path].join(" "));

      seen.push(path);

      missing.delete(path);
    }

    return seen;
  });

  return {
    error: Stream.mkString(Stream.decodeText(handle.stderr)),
    exitCode: handle.exitCode,
    pid: handle.pid,
    events,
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

    it("goes on when it looks again at each level of a deep tree it skipped while it could not read its folder", async () => {
      const depth = 5000;

      const seen = await runTest(
        Effect.gen(function* skipDeepTree() {
          const fs = yield* FileSystem.FileSystem;
          const folder = yield* fs.makeTempDirectoryScoped();

          yield* Effect.addFinalizer(() =>
            Effect.ignore(run('chmod 755 "$1" && rm -rf "$1/d"', folder))
          );

          yield* run(
            `cd "$1" && perl -e 'for (1..${depth}) { mkdir "d" or die $!; chdir "d" or die $! }'`,
            folder
          );

          const { pid, until } = yield* watchWith([command], folder);

          yield* until(ready);

          process.kill(pid, "SIGSTOP");

          yield* run(
            `cd "$1" && perl -e 'for (1..${depth}) { chdir "d" or die $!; utime undef, undef, "." or die $! }' && chmod 311 "$1" && touch "$1/skipped"`,
            folder
          );

          process.kill(pid, "SIGCONT");

          yield* until("skipped");

          yield* run('chmod 755 "$1" && touch "$1/end"', folder);

          return yield* until("end");
        })
      );

      expect(seen).toContain("end");
    });

    it("follows a folder made below a folder that could not be passed through for a moment, when an event about that folder comes late", async () => {
      const seen = await runTest(
        Effect.gen(function* barMiddle() {
          const fs = yield* FileSystem.FileSystem;
          const folder = yield* fs.makeTempDirectoryScoped();

          yield* Effect.addFinalizer(() =>
            Effect.ignore(run('chmod -R u+rwx "$1"', folder))
          );

          yield* fs.makeDirectory(`${folder}/a/b`, { recursive: true });

          const { pid, until } = yield* watchWith([command], folder, 1);

          yield* until(ready);

          yield* run('mkdir "$1/c"', folder);

          yield* until("c");

          process.kill(pid, "SIGSTOP");

          yield* run('cd "$1" && mkdir a/b/new && chmod 644 a', folder);

          process.kill(pid, "SIGCONT");

          yield* until("a/b/new");

          yield* run('cd "$1" && chmod 755 a && touch a/b/new/file', folder);

          return yield* until("a/b/new/file");
        })
      );

      expect(seen).toContain("a/b/new/file");
    });

    it("keeps following a folder when the folder above cannot be passed through for a moment", async () => {
      const seen = await runTest(
        Effect.gen(function* barParent() {
          const fs = yield* FileSystem.FileSystem;
          const folder = yield* fs.makeTempDirectoryScoped();

          yield* Effect.addFinalizer(() =>
            Effect.ignore(run('chmod -R u+rwx "$1"', folder))
          );

          yield* fs.makeDirectory(`${folder}/a/b`, { recursive: true });

          const { pid, until } = yield* watchWith([command], folder);

          yield* until(ready);

          process.kill(pid, "SIGSTOP");

          yield* run('cd "$1" && touch a/b && chmod 644 a', folder);

          process.kill(pid, "SIGCONT");

          yield* until("a/b");

          yield* run('cd "$1" && chmod 755 a && touch a/b/file', folder);

          return yield* until("a/b/file");
        })
      );

      expect(seen).toContain("a/b/file");
    });

    it("follows a folder that it could not watch while it could not be passed through, once it can be", async () => {
      const seen = await runTest(
        Effect.gen(function* watchAfterUnbar() {
          const fs = yield* FileSystem.FileSystem;
          const folder = yield* fs.makeTempDirectoryScoped();

          yield* Effect.addFinalizer(() =>
            Effect.ignore(run('chmod -R u+rwx "$1"', folder))
          );

          const { pid, until } = yield* watchWith([command], folder);

          yield* until(ready);

          process.kill(pid, "SIGSTOP");

          yield* run('mkdir "$1/a" && chmod 644 "$1/a"', folder);

          process.kill(pid, "SIGCONT");

          yield* until("a");

          yield* run('touch "$1/between"', folder);

          yield* until("between");

          yield* run('chmod 755 "$1/a" && touch "$1/a/file"', folder);

          return yield* until("a/file");
        })
      );

      expect(seen).toContain("a/file");
    });

    it("keeps following the folders below a folder while it cannot read that folder", async () => {
      const seen = await runTest(
        Effect.gen(function* lockMiddle() {
          const fs = yield* FileSystem.FileSystem;
          const folder = yield* fs.makeTempDirectoryScoped();

          yield* Effect.addFinalizer(() =>
            Effect.ignore(run('chmod -R u+rwx "$1"', folder))
          );

          yield* fs.makeDirectory(`${folder}/a/b/c`, { recursive: true });

          const { until } = yield* watchWith([command], folder);

          yield* until(ready);

          yield* run('chmod 311 "$1/a"', folder);

          yield* until("a");

          yield* run('touch "$1/a/b/c/file"', folder);

          return yield* until("a/b/c/file");
        })
      );

      expect(seen).toContain("a/b/c/file");
    });

    it("follows the folders in a new folder that it could not reach again before it looked into them", async () => {
      const seen = await runTest(
        Effect.gen(function* evictBeforeScan() {
          const fs = yield* FileSystem.FileSystem;
          const folder = yield* fs.makeTempDirectoryScoped();

          yield* Effect.addFinalizer(() =>
            Effect.ignore(run('chmod -R u+rwx "$1"', folder))
          );

          yield* run(
            'cd "$1" && mkdir -p root/a outside/x/s0/c outside/x/s1/c',
            folder
          );

          const { pid, until } = yield* watchWith(
            [command],
            `${folder}/root`,
            2
          );

          yield* until(ready);

          process.kill(pid, "SIGSTOP");

          yield* run(
            'cd "$1" && mv outside/x root/a/x && chmod 311 root',
            folder
          );

          process.kill(pid, "SIGCONT");

          yield* until("a/x/s0", "a/x/s1");

          yield* run(
            'cd "$1/root" && chmod 755 . && touch a/x/s0/c/file a/x/s1/c/file',
            folder
          );

          return yield* until("a/x/s0/c/file", "a/x/s1/c/file");
        })
      );

      expect(seen).toStrictEqual(
        expect.arrayContaining(["a/x/s0/c/file", "a/x/s1/c/file"])
      );
    });

    it("reports each of many files made in a folder it cannot reach, and follows a folder made among them", async () => {
      const files = Array.from({ length: 300 }, (_, at) => `a/f${at}`);

      const seen = await runTest(
        Effect.gen(function* manyNoted() {
          const fs = yield* FileSystem.FileSystem;
          const folder = yield* fs.makeTempDirectoryScoped();

          yield* Effect.addFinalizer(() =>
            Effect.ignore(run('chmod -R u+rwx "$1"', folder))
          );

          yield* fs.makeDirectory(`${folder}/a`);

          const { pid, until } = yield* watchWith([command], folder, 1);

          yield* until(ready);

          yield* run('mkdir "$1/b"', folder);

          yield* until("b");

          process.kill(pid, "SIGSTOP");

          yield* run(
            `cd "$1" && touch ${files.join(" ")} && mkdir a/late && chmod 311 .`,
            folder
          );

          process.kill(pid, "SIGCONT");

          const before = yield* until(...files, "a/late");

          yield* run('cd "$1" && chmod 755 . && touch a/late/file', folder);

          return [...before, ...(yield* until("a/late/file"))];
        })
      );

      expect(seen).toStrictEqual(
        expect.arrayContaining([...files, "a/late", "a/late/file"])
      );
    });

    it("reports each of many files made in a folder it cannot reach only once", async () => {
      const files = Array.from({ length: 300 }, (_, at) => `a/f${at}`);

      const events = await runTest(
        Effect.gen(function* manyNotedOnce() {
          const fs = yield* FileSystem.FileSystem;
          const folder = yield* fs.makeTempDirectoryScoped();

          yield* Effect.addFinalizer(() =>
            Effect.ignore(run('chmod -R u+rwx "$1"', folder))
          );

          yield* fs.makeDirectory(`${folder}/a`);

          const watching = yield* watchWith([command], folder, 1);

          yield* watching.until(ready);

          yield* run('mkdir "$1/b"', folder);

          yield* watching.until("b");

          process.kill(watching.pid, "SIGSTOP");

          yield* run(
            `cd "$1" && touch ${files.join(" ")} && mkdir a/late && chmod 311 .`,
            folder
          );

          process.kill(watching.pid, "SIGCONT");

          yield* watching.until(...files, "a/late");

          yield* run('cd "$1" && chmod 755 . && touch a/late/file', folder);

          yield* watching.until("a/late/file");

          return watching.events;
        })
      );

      const renamed = new Set(
        [...files, "a/late"].map((path) => `rename ${path}`)
      );

      expect(events.filter((event) => renamed.has(event))).toHaveLength(
        files.length + 1
      );
    });

    it.each([0, 1.5, Number.NaN])(
      "ends before it is ready when it may keep %s descriptors open",
      async (kept) => {
        const { error, exitCode } = await runTest(
          Effect.gen(function* badLimit() {
            const fs = yield* FileSystem.FileSystem;
            const folder = yield* fs.makeTempDirectoryScoped();

            yield* fs.makeDirectory(`${folder}/a`);

            const watching = yield* watchWith([command], folder, kept);

            yield* Effect.flip(watching.until(ready));

            return {
              error: yield* watching.error,
              exitCode: yield* watching.exitCode,
            };
          })
        );

        expect({ error, exitCode }).toStrictEqual({
          error: `the descriptor limit ${kept} is not a whole number of at least 1`,
          exitCode: 1,
        });
      }
    );

    it("reports the removal of an entry named like its folder while it cannot read its folder", async () => {
      const events = await runTest(
        Effect.gen(function* removeNamesake() {
          const fs = yield* FileSystem.FileSystem;
          const folder = yield* fs.makeTempDirectoryScoped();

          yield* Effect.addFinalizer(() =>
            Effect.ignore(run('chmod -R u+rwx "$1"', folder))
          );

          yield* fs.makeDirectory(`${folder}/root/root`, { recursive: true });

          const watching = yield* watchWith([command], `${folder}/root`);

          yield* watching.until(ready);

          yield* run('cd "$1" && chmod 311 root && rmdir root/root', folder);

          yield* run('cd "$1" && chmod 755 root && touch root/end', folder);

          yield* watching.until("end");

          return watching.events;
        })
      );

      expect(events).toContain("rename root");
    });

    it("reports the removal of an entry named like its folder that is gone before it looks at an event of its folder", async () => {
      const events = await runTest(
        Effect.gen(function* removeNamesakeUnseen() {
          const fs = yield* FileSystem.FileSystem;
          const folder = yield* fs.makeTempDirectoryScoped();

          yield* Effect.addFinalizer(() =>
            Effect.ignore(run('chmod -R u+rwx "$1"', folder))
          );

          yield* fs.makeDirectory(`${folder}/root/root`, { recursive: true });

          const watching = yield* watchWith([command], `${folder}/root`);

          yield* watching.until(ready);

          process.kill(watching.pid, "SIGSTOP");

          yield* run(
            'cd "$1" && chmod 311 root && rmdir root/root && chmod 755 root && touch root/end',
            folder
          );

          process.kill(watching.pid, "SIGCONT");

          yield* watching.until("end");

          return watching.events;
        })
      );

      expect(events).toContain("rename root");
    });

    it.skipIf(name !== "Bun")(
      "looks again at what it noted below its folder when its folder, which has an entry of its own name, can be read again, on Bun",
      async () => {
        const seen = await runTest(
          Effect.gen(function* unlockWithNamesake() {
            const fs = yield* FileSystem.FileSystem;
            const folder = yield* fs.makeTempDirectoryScoped();

            yield* Effect.addFinalizer(() =>
              Effect.ignore(run('chmod -R u+rwx "$1"', folder))
            );

            yield* run('mkdir -p "$1/root/root" "$1/root/a"', folder);

            const { until } = yield* watchWith([command], `${folder}/root`, 1);

            yield* until(ready);

            yield* run('mkdir "$1/root/c"', folder);

            yield* until("c");

            yield* run('cd "$1" && chmod 311 root && mkdir root/a/x', folder);

            yield* until("a/x");

            yield* run(
              'cd "$1" && chmod 755 root && touch root/a/x/file',
              folder
            );

            return yield* until("a/x/file");
          })
        );

        expect(seen).toContain("a/x/file");
      }
    );

    it.skipIf(name !== "Bun")(
      "reports no entry named like a folder it follows when that folder can only be passed through, on Bun",
      async () => {
        const events = await runTest(
          Effect.gen(function* lockFollowed() {
            const fs = yield* FileSystem.FileSystem;
            const folder = yield* fs.makeTempDirectoryScoped();

            yield* Effect.addFinalizer(() =>
              Effect.ignore(run('chmod -R u+rwx "$1"', folder))
            );

            yield* fs.makeDirectory(`${folder}/a`);

            const watching = yield* watchWith([command], folder);

            yield* watching.until(ready);

            yield* run('chmod 311 "$1/a"', folder);

            yield* watching.until("a");

            yield* run('touch "$1/end"', folder);

            yield* watching.until("end");

            return watching.events;
          })
        );

        expect(events.filter((event) => event.endsWith(" a/a"))).toStrictEqual(
          []
        );
      }
    );

    it.skipIf(name !== "Bun")(
      "reports an entry named like a folder at once when it cannot tell whether there is one, and none when it can tell there is none, on Bun",
      async () => {
        const events = await runTest(
          Effect.gen(function* lockAbove() {
            const fs = yield* FileSystem.FileSystem;
            const folder = yield* fs.makeTempDirectoryScoped();

            yield* Effect.addFinalizer(() =>
              Effect.ignore(run('chmod -R u+rwx "$1"', folder))
            );

            yield* run('mkdir -p "$1/x/y" "$1/p/q"', folder);

            const watching = yield* watchWith([command], folder, 1);

            yield* watching.until(ready);

            yield* run('mkdir "$1/c"', folder);

            yield* watching.until("c");

            yield* run('chmod 311 "$1/p/q"', folder);

            yield* watching.until("p/q");

            process.kill(watching.pid, "SIGSTOP");

            yield* run('touch "$1/x/y" && chmod 311 "$1/x"', folder);

            process.kill(watching.pid, "SIGCONT");

            yield* watching.until("x/y", "x/y/y");

            yield* run('chmod 755 "$1/x" && touch "$1/end"', folder);

            yield* watching.until("end");

            return watching.events;
          }).pipe(Effect.timeout("2 seconds"))
        );

        expect({
          known: events.filter((event) => event.endsWith(" p/q/q")),
          unknown: events.filter((event) => event.endsWith(" x/y/y")),
        }).toStrictEqual({ known: [], unknown: ["change x/y/y"] });
      }
    );

    it.skipIf(name !== "Bun")(
      "reports an entry named like a folder whose folder above it cannot read, also when Bun drops the event that gives the right back, on Bun",
      async () => {
        const folders = Array.from({ length: 12 }, (_, at) => `x${at}`);

        const seen = await runTest(
          Effect.gen(function* lockAboveDropUnlock() {
            const fs = yield* FileSystem.FileSystem;
            const folder = yield* fs.makeTempDirectoryScoped();

            yield* Effect.addFinalizer(() =>
              Effect.ignore(run('chmod -R u+rwx "$1"', folder))
            );

            yield* run(
              [
                'cd "$1" && mkdir',
                ...folders.flatMap((at) => [at, `${at}/y`]),
              ].join(" "),
              folder
            );

            const watching = yield* watchWith([command], folder, 1);

            yield* watching.until(ready);

            yield* run('mkdir "$1/c"', folder);

            yield* watching.until("c");

            yield* run(
              [
                'cd "$1" && perl -MTime::HiRes=time,usleep -e',
                `'my $at = 0; for my $x (@ARGV) { mkdir "$x/y/y" or die $!; chmod 0311, $x or die $!; my $until = time + 0.0002 * ($at++ % 6 + 1); 1 while time < $until; chmod 0755, $x or die $!; usleep 20000 }'`,
                folders.join(" "),
              ].join(" "),
              folder
            );

            yield* run('touch "$1/end"', folder);

            return yield* watching.until(
              ...folders.map((at) => `${at}/y/y`),
              "end"
            );
          }).pipe(Effect.timeout("4 seconds"))
        );

        expect(seen).toContain("end");
      }
    );

    it.skipIf(name !== "Bun")(
      "reports the removal of an entry named like its folder only once while it cannot read its folder, on Bun",
      async () => {
        const events = await runTest(
          Effect.gen(function* removeNamesakeOnce() {
            const fs = yield* FileSystem.FileSystem;
            const folder = yield* fs.makeTempDirectoryScoped();

            yield* Effect.addFinalizer(() =>
              Effect.ignore(run('chmod -R u+rwx "$1"', folder))
            );

            yield* fs.makeDirectory(`${folder}/root/root`, { recursive: true });

            const watching = yield* watchWith([command], `${folder}/root`);

            yield* watching.until(ready);

            yield* run('cd "$1" && chmod 311 root && rmdir root/root', folder);

            yield* run('cd "$1" && chmod 755 root && touch root/end', folder);

            yield* watching.until("end");

            return watching.events;
          })
        );

        expect(events.filter((event) => event === "rename root")).toStrictEqual(
          ["rename root"]
        );
      }
    );

    it("looks again at what it noted while a folder above its folder could not be passed through, at the next event after it can be", async () => {
      const seen = await runTest(
        Effect.gen(function* barAboveRoot() {
          const fs = yield* FileSystem.FileSystem;
          const folder = yield* fs.makeTempDirectoryScoped();

          yield* Effect.addFinalizer(() =>
            Effect.ignore(run('chmod -R u+rwx "$1"', folder))
          );

          yield* fs.makeDirectory(`${folder}/root`);

          const { pid, until } = yield* watchWith([command], `${folder}/root`);

          yield* until(ready);

          process.kill(pid, "SIGSTOP");

          yield* run('mkdir "$1/root/new" && chmod 644 "$1"', folder);

          process.kill(pid, "SIGCONT");

          yield* until("new");

          yield* run('chmod 755 "$1" && touch "$1/root/other"', folder);

          yield* until("other");

          yield* run('touch "$1/root/new/file"', folder);

          return yield* until("new/file");
        })
      );

      expect(seen).toContain("new/file");
    });

    it("reports what is in a folder that it could not look into, once it can", async () => {
      const files = ["b/c/x/f", "b/c/x/z/f", "b/c/y/f", "b/c/y/z/f"];

      const seen = await runTest(
        Effect.gen(function* failedScan() {
          const fs = yield* FileSystem.FileSystem;
          const folder = yield* fs.makeTempDirectoryScoped();

          yield* Effect.addFinalizer(() =>
            Effect.ignore(run('chmod -R u+rwx "$1"', folder))
          );

          yield* fs.makeDirectory(`${folder}/root/b`, { recursive: true });

          const { pid, until } = yield* watchWith(
            [command],
            `${folder}/root`,
            2
          );

          yield* until(ready);

          process.kill(pid, "SIGSTOP");

          yield* run(
            `cd "$1/root" && mkdir -p b/c/x/z b/c/y/z && touch ${files.join(" ")} && chmod 644 "$1"`,
            folder
          );

          process.kill(pid, "SIGCONT");

          const before = yield* until("b/c");

          yield* run('chmod 755 "$1" && touch "$1/root/other"', folder);

          return [...before, ...(yield* until(...files, "other"))];
        })
      );

      expect(seen).toStrictEqual(expect.arrayContaining(files));
    });

    it("follows a folder named like its folder, made while it could not read the folders above", async () => {
      const seen = await runTest(
        Effect.gen(function* namesakeInClosedFolder() {
          const fs = yield* FileSystem.FileSystem;
          const folder = yield* fs.makeTempDirectoryScoped();

          yield* Effect.addFinalizer(() =>
            Effect.ignore(run('chmod -R u+rwx "$1"', folder))
          );

          yield* fs.makeDirectory(`${folder}/out`);

          const { pid, until } = yield* watchWith([command], folder);

          yield* until(ready);

          const others = Array.from({ length: 40 }, (_, at) => `f${at}`);

          yield* run(`cd "$1" && mkdir ${others.join(" ")}`, folder);

          yield* until(...others);

          process.kill(pid, "SIGSTOP");

          yield* run(
            'cd "$1" && chmod 311 . && mkdir out/out && touch skipped',
            folder
          );

          process.kill(pid, "SIGCONT");

          const before = yield* until("skipped");

          yield* run('chmod 755 "$1" && touch "$1/out/out/file"', folder);

          return [...before, ...(yield* until("out/out/file"))];
        })
      );

      expect(seen).toStrictEqual(
        expect.arrayContaining(["out/out", "out/out/file"])
      );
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

          yield* Effect.addFinalizer(() =>
            Effect.ignore(run('chmod -R u+rwx "$1"', folder))
          );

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
      "reports no folder it follows again after it could not read its folder, on a file system without birth times, on Bun",
      async () => {
        const seen = await runTest(
          Effect.gen(function* recheckWithoutBirthTimes() {
            const folder = yield* withoutBirthTimes;

            yield* Effect.addFinalizer(() =>
              Effect.ignore(run('chmod -R u+rwx "$1"', folder))
            );

            yield* run('mkdir -p "$1/a/b"', folder);

            const { until } = yield* watchWith([command], folder);

            yield* until(ready);

            yield* run('chmod 311 "$1" && mkdir "$1/new"', folder);

            yield* until("new");

            yield* run('chmod 755 "$1" && touch "$1/end"', folder);

            return yield* until("end");
          })
        );

        expect({
          again: seen.filter((path) => path === "a" || path.startsWith("a/")),
          last: seen.at(-1),
        }).toStrictEqual({ again: [], last: "end" });
      }
    );

    it.skipIf(!canMountExt4 || name !== "Bun")(
      "reports the removal of an entry named like its folder while it cannot read its folder, on a file system without birth times, on Bun",
      async () => {
        const events = await runTest(
          Effect.gen(function* removeNamesakeWithoutBirthTimes() {
            const folder = yield* withoutBirthTimes;

            yield* Effect.addFinalizer(() =>
              Effect.ignore(run('chmod -R u+rwx "$1"', folder))
            );

            yield* run('mkdir "$1/watched"', folder);

            const watching = yield* watchWith([command], folder);

            yield* watching.until(ready);

            yield* run('chmod 311 "$1" && rmdir "$1/watched"', folder);

            yield* run('chmod 755 "$1" && touch "$1/end"', folder);

            yield* watching.until("end");

            return watching.events;
          })
        );

        expect(events).toContain("rename watched");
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

    it.skipIf(!canMountExt4 || name !== "Bun")(
      "goes on when an entry named like its folder is made while it cannot read its folder, on a file system without birth times, on Bun",
      async () => {
        const seen = await runTest(
          Effect.gen(function* makeNamesakeWithoutBirthTimes() {
            const folder = yield* withoutBirthTimes;

            yield* Effect.addFinalizer(() =>
              Effect.ignore(run('chmod -R u+rwx "$1"', folder))
            );

            const { until } = yield* watchWith([command], folder);

            yield* until(ready);

            yield* run('chmod 311 "$1" && mkdir "$1/watched"', folder);

            yield* run('chmod 755 "$1" && touch "$1/end"', folder);

            return yield* until("end");
          })
        );

        expect(seen).toContain("end");
      }
    );

    it.skipIf(!canMountExt4 || name !== "Bun")(
      "reports no folder it follows again after more events than it notes one by one, on a file system without birth times, on Bun",
      async () => {
        const files = Array.from({ length: 300 }, (_, at) => `a/f${at}`);

        const events = await runTest(
          Effect.gen(function* manyNotedWithoutBirthTimes() {
            const folder = yield* withoutBirthTimes;

            yield* Effect.addFinalizer(() =>
              Effect.ignore(run('chmod -R u+rwx "$1"', folder))
            );

            yield* run('mkdir -p "$1/a/k" && touch "$1/a/k/old"', folder);

            const watching = yield* watchWith([command], folder, 1);

            yield* watching.until(ready);

            yield* run('mkdir "$1/b"', folder);

            yield* watching.until("b");

            process.kill(watching.pid, "SIGSTOP");

            yield* run(
              `cd "$1" && perl -e 'for (0..299) { open my $f, ">", "a/f$_" or die $!; close $f; unlink "a/f$_" or die $! }' && chmod 311 .`,
              folder
            );

            process.kill(watching.pid, "SIGCONT");

            yield* watching.until(...files);

            yield* run('chmod 755 "$1" && touch "$1/end"', folder);

            yield* watching.until("end");

            return watching.events;
          })
        );

        expect(
          events.filter((event) => / a\/k(?:\/|$)/u.test(event))
        ).toStrictEqual([]);
      }
    );

    it.skipIf(!canMountExt4 || name !== "Bun")(
      "follows a folder made again with the same inode among more events than it notes one by one, on a file system without birth times, on Bun",
      async () => {
        const files = Array.from({ length: 300 }, (_, at) => `a/f${at}`);

        const { inodes, seen } = await runTest(
          Effect.gen(function* reuseInodeAmongMany() {
            const folder = yield* withoutBirthTimes;

            yield* Effect.addFinalizer(() =>
              Effect.ignore(run('chmod -R u+rwx "$1"', folder))
            );

            yield* run('mkdir -p "$1/a/k"', folder);

            const { pid, until } = yield* watchWith([command], folder, 1);

            yield* until(ready);

            yield* run('mkdir "$1/b"', folder);

            yield* until("b");

            yield* run(fillInodes, folder);

            process.kill(pid, "SIGSTOP");

            const reused = yield* run(
              [
                'cd "$1" && stat -c %i a/k && rm -rf a/k && mkdir a/k && stat -c %i a/k &&',
                `rm ../fill/0 && perl -e 'for (0..299) { open my $f, ">", "a/f$_" or die $!; close $f; unlink "a/f$_" or die $! }' &&`,
                "chmod 311 .",
              ].join(" "),
              folder
            );

            process.kill(pid, "SIGCONT");

            yield* until(...files);

            yield* run('chmod 755 "$1" && touch "$1/a/k/file"', folder);

            return { inodes: new Set(reused), seen: yield* until("a/k/file") };
          })
        );

        expect({ inodes: inodes.size, last: seen.at(-1) }).toStrictEqual({
          inodes: 1,
          last: "a/k/file",
        });
      }
    );

    it.skipIf(!canMountExt4 || name !== "Bun")(
      "reports no folder it follows again at each change of that folder after it followed it anew, on a file system without birth times, on Bun",
      async () => {
        const events = await runTest(
          Effect.gen(function* touchRefollowed() {
            const folder = yield* withoutBirthTimes;

            yield* Effect.addFinalizer(() =>
              Effect.ignore(run('chmod -R u+rwx "$1"', folder))
            );

            yield* run('mkdir -p "$1/a/k"', folder);

            const watching = yield* watchWith([command], folder);

            yield* watching.until(ready);

            process.kill(watching.pid, "SIGSTOP");

            yield* run(
              'cd "$1" && rm -rf a/k && mkdir a/k && chmod 000 a/k',
              folder
            );

            process.kill(watching.pid, "SIGCONT");

            yield* watching.until("a/k");

            yield* run('chmod 755 "$1/a/k" && touch "$1/a/k/file"', folder);

            yield* watching.until("a/k/file");

            const before = watching.events.length;

            yield* run(
              'for at in 1 2 3; do touch "$1/a/k"; sleep 0.05; done; touch "$1/end"',
              folder
            );

            yield* watching.until("end");

            return watching.events.slice(before);
          })
        );

        expect(
          events.filter((event) => event.startsWith("rename a/k/"))
        ).toStrictEqual([]);
      }
    );

    it.skipIf(!canMountExt4 || name !== "Bun")(
      "goes on when an entry named like its folder is made while it can only read its folder, on a file system without birth times, on Bun",
      async () => {
        const seen = await runTest(
          Effect.gen(function* makeNamesakeBarred() {
            const folder = yield* withoutBirthTimes;

            yield* Effect.addFinalizer(() =>
              Effect.ignore(run('chmod -R u+rwx "$1"', folder))
            );

            const { pid, until } = yield* watchWith([command], folder);

            yield* until(ready);

            process.kill(pid, "SIGSTOP");

            yield* run('mkdir "$1/watched" && chmod 644 "$1"', folder);

            process.kill(pid, "SIGCONT");

            yield* until("watched");

            yield* run('chmod 755 "$1" && touch "$1/watched/file"', folder);

            return yield* until("watched/file");
          })
        );

        expect(seen).toContain("watched/file");
      }
    );

    it.skipIf(!canMountExt4 || name !== "Bun")(
      "reports an entry named like its folder that is made and removed before it looks at the event, and goes on, on a file system without birth times, on Bun",
      async () => {
        const events = await runTest(
          Effect.gen(function* shortLivedRootNamesake() {
            const folder = yield* withoutBirthTimes;

            const watching = yield* watchWith([command], folder);

            yield* watching.until(ready);

            process.kill(watching.pid, "SIGSTOP");

            yield* run('mkdir "$1/watched" && rmdir "$1/watched"', folder);

            process.kill(watching.pid, "SIGCONT");

            yield* run('touch "$1/end"', folder);

            yield* watching.until("end");

            return watching.events;
          })
        );

        expect(events).toContain("rename watched");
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

const repository = new URL("../../../..", import.meta.url).pathname;

const coverage = createCoverageTracker();

const places = ["Top", "Mid", "Low", "Bot"] as const;

type SpecPlace = (typeof places)[number];

const changeKinds = [
  "bar",
  "link",
  "lock",
  "make",
  "remove",
  "touch",
  "unbar",
  "unlock",
] as const;

type SpecChange = readonly [(typeof changeKinds)[number], SpecPlace];

type Entry = "Link" | "Missing" | { readonly Dir: number };

const pathOf = {
  Bot: "root/out/out/in",
  Low: "root/out/out",
  Mid: "root/out",
  Top: "root",
};

const isFolder = (entry: Entry | undefined) =>
  entry !== undefined && entry !== "Link" && entry !== "Missing";

const below: Record<SpecPlace, readonly SpecPlace[]> = {
  Bot: [],
  Low: ["Bot"],
  Mid: ["Low", "Bot"],
  Top: ["Mid", "Low", "Bot"],
};

type StartPlace = Exclude<SpecPlace, "Top">;

const changeScriptOf = ([kind, place]: SpecChange) => {
  const path = pathOf[place];

  const scripts = {
    bar: `chmod 644 ${path}`,
    link: `rm -rf ${path} && ln -sT "$1/outside" ${path}`,
    lock: `chmod 311 ${path}`,
    make: `mkdir ${path}`,
    remove: `rm -rf ${path}`,
    touch: `touch ${path}`,
    unbar: `chmod 755 ${path}`,
    unlock: `chmod 755 ${path}`,
  };

  return `cd "$1" && ${scripts[kind]}`;
};

const watchedInodes = Effect.fnUntraced(function* inotifyWatchesOf(
  pid: number
) {
  const fs = yield* FileSystem.FileSystem;
  const fds = yield* fs.readDirectory(`/proc/${pid}/fdinfo`);

  const texts = yield* Effect.all(
    fds.map((fd) =>
      fs
        .readFileString(`/proc/${pid}/fdinfo/${fd}`)
        .pipe(Effect.orElseSucceed(() => ""))
    )
  );

  return new Set(
    texts.flatMap((text) =>
      [...text.matchAll(/^inotify .* ino:(?<ino>[0-9a-f]+) /gmu)].map(
        ({ groups }) => Number.parseInt(groups?.["ino"] ?? "", 16)
      )
    )
  );
});

const inodeOf = Effect.fnUntraced(function* inodeAt(path: string) {
  const fs = yield* FileSystem.FileSystem;
  const { ino } = yield* fs.stat(path);

  return Number(Option.getOrThrow(ino));
});

const againstWatcherSpec = Effect.fnUntraced(function* replay(
  command: string,
  start: readonly StartPlace[],
  changes: readonly SpecChange[],
  paused: number
) {
  const fs = yield* FileSystem.FileSystem;
  const folder = yield* fs.makeTempDirectoryScoped();

  yield* Effect.addFinalizer(() =>
    Effect.ignore(run('chmod -R u+rwx "$1"', folder))
  );

  yield* run(
    `cd "$1" && mkdir outside root ${start.map((place) => pathOf[place]).join(" ")}`,
    folder
  );

  const entries = new Map<SpecPlace, Entry>(
    places.map((place) => [
      place,
      place === "Top" || start.includes(place) ? { Dir: 0 } : "Missing",
    ])
  );

  const made = new Map<SpecPlace, number>(places.map((place) => [place, 0]));

  const readable = new Map<SpecPlace, boolean>(
    places.map((place) => [place, true])
  );

  const passable = new Map<SpecPlace, boolean>(
    places.map((place) => [place, true])
  );

  const watching = yield* watchWith([command], `${folder}/root`, 1);

  const outside = yield* inodeOf(`${folder}/outside`);

  const inodes = new Map<SpecPlace, number>();

  const keepInodes = Effect.fnUntraced(function* statPlaces() {
    for (const place of ["Mid", "Low", "Bot"] as const) {
      if (isFolder(entries.get(place))) {
        const inode = yield* Effect.option(
          inodeOf(`${folder}/${pathOf[place]}`)
        );

        if (Option.isSome(inode)) {
          inodes.set(place, inode.value);
        }
      }
    }
  });

  yield* keepInodes();

  let syncs = 0;

  const observe = Effect.fnUntraced(function* observeWatcher() {
    syncs += 1;

    yield* Effect.ignore(run(`touch "$1/root/.sync-${syncs}"`, folder));

    const ended = yield* watching.until(`.sync-${syncs}`).pipe(
      Effect.as(false),
      Effect.catch(() => watching.exitCode.pipe(Effect.as(true))),
      Effect.timeout("2 seconds")
    );

    const watched = ended
      ? new Set<number>()
      : yield* watchedInodes(watching.pid);

    const followed: SpecPlace[] = [];

    for (const place of ["Mid", "Low", "Bot"] as const) {
      const inode = inodes.get(place);

      if (
        !ended &&
        isFolder(entries.get(place)) &&
        inode !== undefined &&
        watched.has(inode)
      ) {
        followed.push(place);
      }
    }

    return {
      ended,
      followed,
      outside: watched.has(outside),
      pending: [],
    };
  });

  const files = () => ({
    fs: places.map((place) => [place, entries.get(place)]),
    passable: places.map((place) => [place, passable.get(place)]),
    readable: places.map((place) => [place, readable.get(place)]),
  });

  yield* watching.until(ready);

  const trace = createTrace({ ...files(), ...(yield* observe()) });

  for (const [at, change] of changes.entries()) {
    const [kind, place] = change;

    if (at === 0 && paused > 0) {
      process.kill(watching.pid, "SIGSTOP");
    }

    if (kind === "remove" || kind === "link") {
      for (const under of below[place]) {
        entries.set(under, "Missing");
      }
    }

    if (kind === "make") {
      made.set(place, (made.get(place) ?? 0) + 1);

      readable.set(place, true);

      passable.set(place, true);
    }

    const entry: Entry | undefined = {
      bar: entries.get(place),
      link: "Link" as const,
      lock: entries.get(place),
      make: { Dir: made.get(place) ?? 0 },
      remove: "Missing" as const,
      touch: entries.get(place),
      unbar: entries.get(place),
      unlock: entries.get(place),
    }[kind];

    entries.set(place, entry ?? "Missing");

    if (kind === "lock" || kind === "unlock") {
      readable.set(place, kind === "unlock");
    }

    if (kind === "bar" || kind === "unbar") {
      passable.set(place, kind === "unbar");
    }

    yield* run(changeScriptOf(change), folder);

    yield* keepInodes();

    trace.step(kind, [place], files());

    if (at + 1 === paused) {
      process.kill(watching.pid, "SIGCONT");
    }

    if (at + 1 >= paused) {
      trace.saw(yield* observe());
    }
  }

  return trace;
});

const matchedChanges: (readonly SpecChange[])[] = [];

const isChange =
  (kind: SpecChange[0], place?: SpecPlace) =>
  ([changed, at]: SpecChange) =>
    changed === kind && (place === undefined || at === place);

const hasInOrder = (
  changes: readonly SpecChange[],
  steps: readonly ((change: SpecChange) => boolean)[]
) => {
  let next = 0;

  for (const change of changes) {
    if (steps[next]?.(change) === true) {
      next += 1;
    }
  }

  return next === steps.length;
};

const requiredPaths = [
  {
    name: "a make while its root is locked, and then the unlock",
    steps: [
      isChange("lock", "Top"),
      isChange("make"),
      isChange("unlock", "Top"),
    ],
  },
  {
    name: "a make below a folder barred before the make's event is handled, and then the unbar",
    steps: [
      isChange("make", "Bot"),
      isChange("bar", "Mid"),
      isChange("unbar", "Mid"),
    ],
  },
];

const checkAgainstWatcherSpec = async (
  model: string,
  trace: Effect.Success<ReturnType<typeof againstWatcherSpec>>
) => {
  const { outcome, ...report } = await runSpockTrace(
    {
      model,
      ndjson: trace.toNdjson(),
      spec: "spec/sandbox-native-watcher.spock",
    },
    { rootDir: repository }
  );

  coverage.record({ ...report, outcome }, trace.lines());

  return outcome;
};

describe.skipIf(!isLinux)(
  "the watcher program against spec/sandbox-native-watcher.spock",
  () => {
    afterAll(() => {
      coverage.assertCoverage({
        requireActions: [
          "make",
          "remove",
          "link",
          "lock",
          "unlock",
          "touch",
          "bar",
          "unbar",
        ],
      });

      for (const { name, steps } of requiredPaths) {
        if (!matchedChanges.some((changes) => hasInOrder(changes, steps))) {
          throw new Error(`no matched watcher trace has ${name}`);
        }
      }
    });

    describe.each(
      runtimes.map((runtime) => ({
        ...runtime,
        model: runtime.name === "Bun" ? "on_bun" : "watcher",
      }))
    )("run by $name", ({ command, model }) => {
      it.each<{
        readonly changes: readonly SpecChange[];
        readonly name: string;
        readonly paused?: number;
        readonly start: readonly StartPlace[];
      }>([
        {
          changes: [
            ["lock", "Top"],
            ["make", "Mid"],
            ["unlock", "Top"],
            ["touch", "Mid"],
          ],
          name: "follows a folder made while it could not read its root",
          start: [],
        },
        {
          changes: [
            ["link", "Mid"],
            ["remove", "Mid"],
            ["make", "Mid"],
            ["make", "Low"],
          ],
          name: "drops a folder swapped for a link and follows the next one",
          start: ["Mid", "Low"],
        },
        {
          changes: [
            ["lock", "Mid"],
            ["touch", "Low"],
            ["unlock", "Mid"],
            ["touch", "Top"],
          ],
          name: "keeps a folder it cannot read with the folder in it, and goes on once it can be read",
          start: ["Mid", "Low"],
        },
        {
          changes: [
            ["lock", "Top"],
            ["touch", "Mid"],
            ["unlock", "Top"],
            ["touch", "Low"],
          ],
          name: "keeps a folder while it cannot reach the folder above it",
          start: ["Mid", "Low"],
        },
        {
          changes: [
            ["make", "Low"],
            ["remove", "Low"],
            ["make", "Low"],
            ["remove", "Top"],
          ],
          name: "follows an entry named like its folder, and ends with its root",
          start: ["Mid"],
        },
        {
          changes: [
            ["lock", "Mid"],
            ["make", "Low"],
            ["unlock", "Mid"],
            ["lock", "Low"],
          ],
          name: "follows a folder made in a folder it could not read",
          start: ["Mid"],
        },
        {
          changes: [
            ["lock", "Top"],
            ["remove", "Low"],
            ["make", "Low"],
            ["unlock", "Top"],
          ],
          name: "follows a folder made again below its root while it could not reach the folder above it",
          start: ["Mid", "Low"],
        },
        {
          changes: [
            ["remove", "Bot"],
            ["make", "Bot"],
            ["lock", "Mid"],
            ["unlock", "Mid"],
          ],
          name: "follows a folder made again below a folder locked before the event came",
          paused: 3,
          start: ["Mid", "Low", "Bot"],
        },
        {
          changes: [
            ["remove", "Bot"],
            ["make", "Bot"],
            ["bar", "Mid"],
            ["unbar", "Mid"],
          ],
          name: "follows a folder made again below a folder barred before the event came",
          paused: 3,
          start: ["Mid", "Low", "Bot"],
        },
        {
          changes: [
            ["touch", "Low"],
            ["bar", "Mid"],
            ["unbar", "Mid"],
            ["touch", "Bot"],
          ],
          name: "keeps a folder below a folder barred before the event about it came",
          paused: 2,
          start: ["Mid", "Low", "Bot"],
        },
        {
          changes: [
            ["make", "Mid"],
            ["make", "Low"],
            ["bar", "Mid"],
            ["unbar", "Mid"],
          ],
          name: "follows a folder in a new folder barred before it could be read",
          paused: 3,
          start: [],
        },
      ])("$name", async ({ changes, paused = 0, start }) => {
        const trace = await runTest(
          againstWatcherSpec(command, start, changes, paused)
        );

        const outcome = await checkAgainstWatcherSpec(model, trace);

        if (outcome.kind === "matches") {
          matchedChanges.push(changes);
        }

        expect(outcome).toStrictEqual({ kind: "matches" });
      });
    });
  }
);
