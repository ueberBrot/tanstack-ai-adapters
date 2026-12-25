import { beforeAll, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { isLinux } from "../../platform.test-utils.ts";
import { runtimes } from "../../runtimes.test-utils.ts";
import { hostWithCommands } from "../../sandbox.test-utils.ts";
import {
  canLimitInotify,
  canMountExt4,
  fillInodes,
  inotifyLimits,
  lastFiles,
  ready,
  run,
  runTest,
  watchActingAfterOpen,
  watchActingAtReports,
  watchActingBeforeTimer,
  readableAtEnd,
  afterSlowTimers,
  watchWithTimeInSteps,
  watchDropping,
  watchDroppingActingAtReports,
  watchDroppingChangesActingAfterOpen,
  watchTellingLongestTimer,
  watchTellingTimers,
  watchWithoutListActingBeforeTimer,
  watchWith,
  watchWithoutWatchList,
  withoutBirthTimes,
} from "./watcher.test-utils.ts";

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

          const expected = files.map((file) => file.replace(/^\//u, ""));

          const seen = yield* until(...expected);

          expect(seen).toStrictEqual(expect.arrayContaining(expected));
        }).pipe(
          Effect.scoped,
          Effect.timeout("2 seconds"),
          Effect.provide(hostWithCommands)
        ),
      { arbitrary: { runs: 10 } }
    );

    it.live(
      "reports a folder as itself, not as an entry of itself, also when it has an entry of that name",
      Effect.fnUntraced(function* reportsAFolderAs() {
        const seen = yield* runTest(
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
      })
    );

    it.live(
      "follows more folders than it may open files at once",
      Effect.fnUntraced(function* followsMoreFoldersThan() {
        const seen = yield* runTest(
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
      })
    );

    it.live(
      "follows a new folder 5000 levels deep",
      Effect.fnUntraced(function* followsANewFolder() {
        const depth = 5000;

        const seen = yield* runTest(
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
      })
    );

    it.live(
      "neither reports nor follows an entry whose path is too long to open",
      Effect.fnUntraced(function* leavesOutTooLong() {
        const { reported, watches } = yield* runTest(
          Effect.gen(function* longPaths() {
            const fs = yield* FileSystem.FileSystem;
            const folder = yield* fs.makeTempDirectoryScoped();

            yield* Effect.addFinalizer(() =>
              Effect.ignore(run('rm -rf "$1"/*', folder))
            );

            const { pid, until } = yield* watchWith([command], folder);

            yield* until(ready);

            yield* run(
              `cd "$1" && perl -e 'my $name = "\\xc3\\xa9" x 127; for (1..18) { mkdir $name or die $!; chdir $name or die $!; for my $size (15, 16) { open my $file, ">", "f" x $size or die $! } }'`,
              folder
            );

            const folders = Array.from({ length: 16 }, () => "é".repeat(127));
            const longest = [...folders, "f".repeat(15)].join("/");
            const before = yield* until(longest);

            yield* run('touch "$1/end"', folder);

            const after = yield* until("end");

            const [count] = yield* run(
              `cat /proc/${pid}/fdinfo/* | grep -c "^inotify wd:"`,
              folder
            );

            return { reported: [...before, ...after], watches: count };
          })
        );

        const sizes = reported.map(
          (path) => new TextEncoder().encode(path).length
        );

        expect(Math.max(...sizes)).toBe(4095);
        expect(watches).toBe("17");
      })
    );

    describe("a deep tree it skipped while it could not read its folder", () => {
      const depth = name === "Bun" ? 2500 : 5000;
      let folder: string;
      let watching: Effect.Success<ReturnType<typeof watchWith>>;

      const changeEachLevel = Effect.gen(
        function* changeBeforeTheWatcherLooks() {
          const fs = yield* FileSystem.FileSystem;

          folder = yield* fs.makeTempDirectoryScoped();

          yield* Effect.addFinalizer(() =>
            Effect.ignore(run('chmod 755 "$1" && rm -rf "$1/d"', folder))
          );

          yield* run(
            `cd "$1" && perl -e 'for (1..${depth}) { mkdir "d" or die $!; chdir "d" or die $! }'`,
            folder
          );

          watching = yield* watchWith([command], folder);

          yield* watching.until(ready);

          process.kill(watching.pid, "SIGSTOP");

          yield* run(
            `cd "$1" && perl -e 'for (1..${depth}) { chdir "d" or die $!; utime undef, undef, "." or die $! }' && chmod 311 "$1" && touch "$1/skipped"`,
            folder
          );
        }
      );

      beforeAll(
        () => changeEachLevel.pipe(Effect.provide(hostWithCommands)),
        30_000
      );

      it.live(
        "goes on when it looks again at each level",
        Effect.fnUntraced(function* goesOnWhenIt() {
          process.kill(watching.pid, "SIGCONT");

          yield* watching.until("skipped");

          yield* runTest(run('chmod 755 "$1" && touch "$1/end"', folder));

          const seen = yield* watching.until("end");

          expect(seen).toContain("end");
        })
      );
    });

    it.live(
      "follows a folder made below a folder that could not be passed through for a moment, when an event about that folder comes late",
      Effect.fnUntraced(function* followsAFolderMade() {
        const seen = yield* runTest(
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
      })
    );

    it.live(
      "follows a folder made below a folder that can be passed through again right after the report that it cannot",
      Effect.fnUntraced(function* followsAfterQuickUnbar() {
        const seen = yield* runTest(
          Effect.gen(function* unbarAtReport() {
            const fs = yield* FileSystem.FileSystem;
            const folder = yield* fs.makeTempDirectoryScoped();

            yield* fs.makeDirectory(`${folder}/x/b`, { recursive: true });

            const { pid, until } = yield* watchActingAtReports(
              command,
              folder,
              ['queueMicrotask(() => fs.chmodSync(at("x"), 0o755));'],
              1
            );

            yield* until(ready);

            yield* run('mkdir "$1/c"', folder);

            yield* until("c");

            process.kill(pid, "SIGSTOP");

            yield* run('cd "$1" && mkdir x/b/new && chmod 644 x', folder);

            process.kill(pid, "SIGCONT");

            yield* until("x/b/new");

            yield* run('sleep 0.2 && touch "$1/x/b/new/file" "$1/end"', folder);

            return yield* until("end");
          }).pipe(Effect.timeout("2 seconds"))
        );

        expect(seen).toContain("x/b/new/file");
      })
    );

    it.live(
      "keeps following a folder when the folder above cannot be passed through for a moment",
      Effect.fnUntraced(function* keepsFollowingAFolder() {
        const seen = yield* runTest(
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
      })
    );

    it.live(
      "follows a folder that it could not watch while it could not be passed through, once it can be",
      Effect.fnUntraced(function* followsAFolderThat() {
        const events = yield* runTest(
          Effect.gen(function* watchAfterUnbar() {
            const fs = yield* FileSystem.FileSystem;
            const folder = yield* fs.makeTempDirectoryScoped();

            yield* Effect.addFinalizer(() =>
              Effect.ignore(run('chmod -R u+rwx "$1"', folder))
            );

            const watching = yield* watchWith([command], folder);

            yield* watching.until(ready);

            process.kill(watching.pid, "SIGSTOP");

            yield* run('mkdir "$1/a" && chmod 644 "$1/a"', folder);

            process.kill(watching.pid, "SIGCONT");

            yield* watching.until("a");

            yield* run('touch "$1/between"', folder);

            yield* watching.until("between");

            const before = watching.events.length;

            yield* run(
              'sleep 0.05 && chmod 755 "$1/a" && touch "$1/a/file"',
              folder
            );

            yield* watching.until("a/file");

            return watching.events.slice(before);
          }).pipe(Effect.timeout("2 seconds"))
        );

        expect(
          events
            .map((event) => event.split(" ")[1])
            .filter((path) => path === "a" || path === "a/file")
            .slice(0, 2)
        ).toStrictEqual(["a", "a/file"]);
      })
    );

    it.live(
      "keeps following the folders below a folder while it cannot read that folder",
      Effect.fnUntraced(function* keepsFollowingTheFolders() {
        const events = yield* runTest(
          Effect.gen(function* lockMiddle() {
            const fs = yield* FileSystem.FileSystem;
            const folder = yield* fs.makeTempDirectoryScoped();

            yield* Effect.addFinalizer(() =>
              Effect.ignore(run('chmod -R u+rwx "$1"', folder))
            );

            yield* fs.makeDirectory(`${folder}/a/b/c`, { recursive: true });

            const watching = yield* watchWith([command], folder);

            yield* watching.until(ready);

            yield* run('chmod 311 "$1/a"', folder);

            yield* watching.until("a");

            yield* run('touch "$1/a/b/c/file"', folder);

            yield* watching.until("a/b/c/file");

            return watching.events;
          }).pipe(Effect.timeout("2 seconds"))
        );

        expect(
          events.filter((event) => / a\/b(?:\/c)?$/u.test(event))
        ).toStrictEqual([]);
      })
    );

    it.live(
      "stops following a folder moved out when a folder it cannot read takes its place before it looks",
      Effect.fnUntraced(function* stopsFollowingAFolder() {
        const events = yield* runTest(
          Effect.gen(function* swapForLocked() {
            const fs = yield* FileSystem.FileSystem;
            const folder = yield* fs.makeTempDirectoryScoped();
            const aside = yield* fs.makeTempDirectoryScoped();

            yield* Effect.addFinalizer(() =>
              Effect.ignore(run('chmod -R u+rwx "$1"', folder))
            );

            yield* fs.makeDirectory(`${folder}/a`);

            const watching = yield* watchWith([command], folder);

            yield* watching.until(ready);

            process.kill(watching.pid, "SIGSTOP");

            yield* run(
              `cd "$1" && mv a "${aside}/moved" && mkdir a && chmod 000 a`,
              folder
            );

            process.kill(watching.pid, "SIGCONT");

            yield* run('sleep 0.1 && touch "$1/moved/file"', aside);

            yield* run('sleep 0.1 && touch "$1/end"', folder);

            yield* watching.until("end");

            return watching.events;
          }).pipe(Effect.timeout("2 seconds"))
        );

        expect(
          events.filter((event) => event.endsWith(" a/file"))
        ).toStrictEqual([]);
      })
    );

    it.live(
      "follows the folders in a new folder that it could not reach again before it looked into them",
      Effect.fnUntraced(function* followsTheFoldersIn() {
        const seen = yield* runTest(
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
      })
    );

    it.live(
      "reports each of many files made in a folder it cannot reach, and follows a folder made among them",
      Effect.fnUntraced(function* reportsEachOfMany() {
        const files = Array.from({ length: 300 }, (_, at) => `a/f${at}`);

        const seen = yield* runTest(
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
      })
    );

    it.live(
      "reports each of many files made in a folder it cannot reach once, and on Bun at most once more when it can",
      Effect.fnUntraced(function* reportsEachOfMany() {
        const files = Array.from({ length: 300 }, (_, at) => `a/f${at}`);

        const events = yield* runTest(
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

        const most = name === "Bun" ? 2 : 1;

        const wrong = [...files, "a/late"].filter((path) => {
          const { length } = events.filter(
            (event) => event === `rename ${path}`
          );

          return length < 1 || length > most;
        });

        expect(wrong).toStrictEqual([]);
      })
    );

    it.live.each([0, 1.5, Number.NaN])(
      "ends before it is ready when it may keep %s descriptors open",
      Effect.fnUntraced(function* endsBeforeItIs(kept) {
        const { error, exitCode } = yield* runTest(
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
      })
    );

    it.live(
      "reports the removal of an entry named like its folder while it cannot read its folder",
      Effect.fnUntraced(function* reportsTheRemovalOf() {
        const events = yield* runTest(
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
      })
    );

    it.live(
      "reports a namesake removal once when a scan sees it before the rename event",
      Effect.fnUntraced(function* reportsTheRemovalOf() {
        const events = yield* runTest(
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

        expect(events.filter((event) => event === "rename root")).toStrictEqual(
          ["rename root"]
        );
      })
    );

    it.live(
      "keeps distinct removals and creations of the root's namesake in order",
      Effect.fnUntraced(function* reportDistinctRenames() {
        const events = yield* runTest(
          Effect.gen(function* remakeNamesake() {
            const fs = yield* FileSystem.FileSystem;
            const folder = yield* fs.makeTempDirectoryScoped();

            yield* fs.makeDirectory(`${folder}/root/root`, { recursive: true });

            const watching = yield* watchWith([command], `${folder}/root`);

            yield* watching.until(ready);

            process.kill(watching.pid, "SIGSTOP");

            yield* run(
              'cd "$1/root" && chmod 755 . && rmdir root && touch a && mkdir root && touch b && rmdir root && touch end',
              folder
            );

            process.kill(watching.pid, "SIGCONT");

            yield* watching.until("end");

            return watching.events;
          }).pipe(Effect.timeout("2 seconds"))
        );

        expect(
          events.filter((event) => event.startsWith("rename "))
        ).toStrictEqual([
          "rename root",
          "rename a",
          "rename root",
          "rename b",
          "rename root",
          "rename end",
        ]);
      })
    );

    it.live.skipIf(name !== "Bun")(
      "reports a later namesake removal even if Bun dropped the earlier event",
      Effect.fnUntraced(function* reportsAnEntryNamed() {
        const events = yield* runTest(
          Effect.gen(function* findGoneTwice() {
            const fs = yield* FileSystem.FileSystem;
            const folder = yield* fs.makeTempDirectoryScoped();

            yield* Effect.addFinalizer(() =>
              Effect.ignore(run('chmod -R u+rwx "$1"', folder))
            );

            yield* fs.makeDirectory(`${folder}/root`);

            const watching = yield* watchWith([command], `${folder}/root`);

            yield* watching.until(ready);

            process.kill(watching.pid, "SIGSTOP");

            yield* run(
              'cd "$1" && mkdir root/root && rmdir root/root && chmod 644 root',
              folder
            );

            process.kill(watching.pid, "SIGCONT");

            yield* watching.until("root");

            yield* run(
              'cd "$1" && sleep 0.1 && chmod 755 root && touch root/found',
              folder
            );

            yield* watching.until("found");

            yield* Effect.sleep("50 millis");

            const before = watching.events.length;

            process.kill(watching.pid, "SIGSTOP");

            yield* run(
              'cd "$1" && mkdir root/root && rmdir root/root && touch root/end',
              folder
            );

            process.kill(watching.pid, "SIGCONT");

            yield* watching.until("end");

            return watching.events.slice(before);
          }).pipe(Effect.timeout("2 seconds"))
        );

        expect(events).toContain("rename root");
      })
    );

    it.live.each([
      {
        acts: ['fs.unlinkSync(at("x"));'],
        change: "the removal of a link",
        make: 'ln -s nowhere "$1/x"',
        reports: ["rename x", "rename x"],
      },
      {
        acts: ['fs.rmdirSync(at("x"));'],
        change: "the removal of a folder",
        make: 'mkdir "$1/x"',
        reports: ["rename x", "rename x"],
      },
      {
        acts: ['fs.renameSync(at("../other"), at("x"));'],
        change: "another file moved to the name of a file",
        make: 'mv "$1/../first" "$1/x"',
        reports: ["rename x", "rename x"],
      },
      {
        acts: ['fs.appendFileSync(at("x"), "more");'],
        change: "a write",
        make: 'mv "$1/../first" "$1/x"',
        reports: ["rename x", "change x"],
      },
      {
        acts: [
          'fs.appendFileSync(at("x"), "more");',
          'fs.appendFileSync(at("x"), "again");',
        ],
        change: "a write right after the report of another write",
        make: 'mv "$1/../first" "$1/x"',
        reports: ["rename x", "change x", "change x"],
      },
      {
        acts: [
          'fs.chmodSync(at("x"), 0o600);',
          'fs.chmodSync(at("x"), 0o640);',
        ],
        change: "a second change of the mode of a folder",
        make: 'mkdir "$1/x"',
        reports:
          name === "Bun"
            ? ["rename x", "change x", "change x"]
            : ["rename x", "rename x", "rename x"],
      },
      {
        acts: ['fs.chmodSync(at("x"), 0o700);'],
        change: "the mode that lets the program read a folder again",
        make: 'mkdir -m 300 "$1/x"',
        reports: ["rename x", name === "Bun" ? "change x" : "rename x"],
      },
      {
        acts: [
          'fs.writeFileSync(at("x"), "third\\n", { flag: "r+" });',
          'fs.writeFileSync(at("x"), "again\\n", { flag: "r+" });',
        ],
        change:
          "a write of the same size, where the kernel counts time in steps,",
        make: 'mv "$1/../first" "$1/x"',
        reports: ["rename x", "change x", "change x"],
        start: watchWithTimeInSteps,
      },
    ])(
      "reports $change that comes right after the report before it",
      Effect.fnUntraced(function* reportsASecondChange({
        acts,
        make,
        reports,
        start = watchActingAtReports,
      }) {
        const events = yield* runTest(
          Effect.gen(function* changeAtReport() {
            const fs = yield* FileSystem.FileSystem;
            const folder = yield* fs.makeTempDirectoryScoped();

            yield* run(
              'cd "$1" && mkdir root && echo first > first && echo other > other',
              folder
            );

            const watching = yield* start(command, `${folder}/root`, acts);

            yield* watching.until(ready);

            yield* run(make, `${folder}/root`);

            yield* run(afterSlowTimers, `${folder}/root`);

            yield* watching.until("end");

            return watching.events;
          }).pipe(Effect.timeout("2 seconds"))
        );

        expect(events.filter((event) => event.endsWith(" x"))).toStrictEqual(
          reports
        );
      })
    );

    it.live.each([
      { entry: "file", make: "touch", remove: "rm" },
      { entry: "folder", make: "mkdir", remove: "rmdir" },
    ])(
      "reports a folder made right at the report of the removal of a $entry with its folder's name",
      Effect.fnUntraced(function* reportsMadeAtRemoval({ make, remove }) {
        const events = yield* runTest(
          Effect.gen(function* makeAtReport() {
            const fs = yield* FileSystem.FileSystem;
            const base = yield* fs.makeTempDirectoryScoped();
            const folder = `${base}/x`;

            yield* run(`mkdir "$1" && ${make} "$1/x"`, folder);

            const watching = yield* watchActingAtReports(command, folder, [
              'fs.mkdirSync(at("x"));',
            ]);

            yield* watching.until(ready);

            yield* run(`${remove} "$1/x"`, folder);

            yield* run(afterSlowTimers, folder);

            yield* watching.until("end");

            return watching.events;
          }).pipe(Effect.timeout("2 seconds"))
        );

        expect(events.filter((event) => event.endsWith(" x"))).toStrictEqual([
          "rename x",
          "rename x",
        ]);
      })
    );

    describe.skipIf(name !== "Bun")("before the second look, on Bun", () => {
      it.live.each([
        { act: 'fs.rmdirSync(at("x"));', change: "removed", make: "mkdir" },
        { act: 'fs.unlinkSync(at("x"));', change: "removed", make: "ln -s a" },
        {
          act: 'fs.renameSync(at("../other"), at("x"));',
          change: "replaced by another folder",
          make: "mkdir",
        },
      ])(
        "reports an entry made with $make and $change just before the second look once more",
        Effect.fnUntraced(function* reportsOnceMore({ act, make }) {
          const events = yield* runTest(
            Effect.gen(function* changeBeforeSecondLook() {
              const fs = yield* FileSystem.FileSystem;
              const base = yield* fs.makeTempDirectoryScoped();
              const folder = `${base}/root`;

              yield* run('mkdir "$1/root" "$1/other"', base);

              const watching = yield* watchActingBeforeTimer(
                command,
                folder,
                act
              );

              yield* watching.until(ready);

              yield* run(`${make} "$1/x"`, folder);

              yield* run(afterSlowTimers, folder);

              yield* watching.until("end");

              return watching.events;
            }).pipe(Effect.timeout("2 seconds"))
          );

          expect(events.filter((event) => event.endsWith(" x"))).toStrictEqual([
            "rename x",
            "rename x",
          ]);
        })
      );

      it.live(
        "reports an entry made in an unreadable folder of its name just before the second look once",
        Effect.fnUntraced(function* reportsNamesakeOnce() {
          const events = yield* runTest(
            Effect.gen(function* makeBeforeSecondLook() {
              const fs = yield* FileSystem.FileSystem;
              const folder = yield* fs.makeTempDirectoryScoped();

              yield* readableAtEnd(folder);

              yield* fs.makeDirectory(`${folder}/x`);

              const watching = yield* watchActingBeforeTimer(
                command,
                folder,
                'fs.mkdirSync(at("x/x"));'
              );

              yield* watching.until(ready);

              yield* run('chmod 311 "$1/x"', folder);

              yield* run(afterSlowTimers, folder);

              yield* watching.until("end");

              return watching.events;
            }).pipe(Effect.timeout("2 seconds"))
          );

          expect(
            events.filter((event) => event.endsWith(" x/x"))
          ).toStrictEqual(["rename x/x"]);
        })
      );

      it.live(
        "reports a removal in a folder that was locked at the second look, once it is unlocked",
        Effect.fnUntraced(function* reportsAfterUnlock() {
          const seen = yield* runTest(
            Effect.gen(function* lockBeforeSecondLook() {
              const fs = yield* FileSystem.FileSystem;
              const folder = yield* fs.makeTempDirectoryScoped();

              yield* readableAtEnd(folder);

              yield* fs.makeDirectory(`${folder}/x`);

              const { until } = yield* watchDropping(
                command,
                folder,
                [["rename", "file"]],
                'fs.unlinkSync(at("x/file")); fs.chmodSync(at("x"), 0);'
              );

              yield* until(ready);

              yield* run('touch "$1/x/file"', folder);

              yield* until("x/file");

              yield* run('sleep 0.2 && touch "$1/locked"', folder);

              yield* until("locked");

              yield* run('chmod 755 "$1/x"', folder);

              yield* run(afterSlowTimers, folder);

              return yield* until("end");
            }).pipe(Effect.timeout("2 seconds"))
          );

          expect(seen).toContain("x/file");
        })
      );

      it.live(
        "follows a folder made just before its parent was locked, once the parent is unlocked just before the second look",
        Effect.fnUntraced(function* followsAfterQuickLock() {
          const seen = yield* runTest(
            Effect.gen(function* lockBriefly() {
              const fs = yield* FileSystem.FileSystem;
              const base = yield* fs.makeTempDirectoryScoped();
              const folder = `${base}/root`;

              yield* readableAtEnd(base);

              yield* fs.makeDirectory(folder);

              const { pid, until } = yield* watchDropping(
                command,
                folder,
                [["change", "root"]],
                "fs.chmodSync(folder, 0o755);"
              );

              yield* until(ready);

              process.kill(pid, "SIGSTOP");

              yield* run('mkdir "$1/x" && chmod 600 "$1"', folder);

              process.kill(pid, "SIGCONT");

              yield* run('sleep 0.2 && touch "$1/x/file"', folder);

              yield* run(afterSlowTimers, folder);

              return yield* until("end");
            }).pipe(Effect.timeout("2 seconds"))
          );

          expect(seen).toContain("x/file");
        })
      );

      it.live(
        "reports that an entry it could not look at went, once its folder is unlocked",
        Effect.fnUntraced(function* reportsUnseenRemoval() {
          const events = yield* runTest(
            Effect.gen(function* removeWhileLocked() {
              const fs = yield* FileSystem.FileSystem;
              const folder = yield* fs.makeTempDirectoryScoped();

              yield* readableAtEnd(folder);

              const watching = yield* watchDropping(command, folder, [
                ["rename", "x"],
              ]);

              yield* watching.until(ready);

              yield* run('chmod 311 "$1" && touch "$1/x"', folder);

              yield* watching.until("x");

              yield* run(
                'cd "$1" && rm x && sleep 0.05 && chmod 755 . && sleep 0.05 && touch end',
                folder
              );

              yield* watching.until("end");

              return watching.events;
            }).pipe(Effect.timeout("2 seconds"))
          );

          expect(events.filter((event) => event === "rename x")).toStrictEqual([
            "rename x",
            "rename x",
          ]);
        })
      );

      it.live(
        "reports a removal right after a report of an entry it could not look at",
        Effect.fnUntraced(function* reportsAfterUnseen() {
          const events = yield* runTest(
            Effect.gen(function* removeAfterUnseen() {
              const fs = yield* FileSystem.FileSystem;
              const folder = yield* fs.makeTempDirectoryScoped();
              const entry = `${folder}/x`;

              yield* readableAtEnd(folder);

              const watching = yield* watchDropping(
                command,
                folder,
                [["rename", "x", 1]],
                'fs.unlinkSync(at("x"));'
              );

              yield* watching.until(ready);

              yield* fs.symlink("a", entry);

              yield* watching.until("x");

              yield* watching.until("x");

              yield* Effect.sleep("15 millis");

              process.kill(watching.pid, "SIGSTOP");

              yield* fs.symlink("a", entry);

              yield* fs.chmod(folder, 0o600);

              process.kill(watching.pid, "SIGCONT");

              yield* watching.until("x");

              yield* fs.chmod(folder, 0o700);

              yield* fs.remove(entry);

              yield* run(afterSlowTimers, folder);

              yield* watching.until("end");

              return watching.events;
            }).pipe(Effect.timeout("2 seconds"))
          );

          expect(events.filter((event) => event === "rename x")).toHaveLength(
            4
          );
        })
      );

      it.live(
        "reports a removal in a locked folder it cannot reach once the folder is unlocked, also when nothing changes later",
        Effect.fnUntraced(function* reportsWithoutLaterEvent() {
          const events = yield* runTest(
            Effect.gen(function* act() {
              const fs = yield* FileSystem.FileSystem;
              const base = yield* fs.makeTempDirectoryScoped();
              const folder = `${base}/root`;

              yield* readableAtEnd(base);

              yield* run('mkdir -p "$1/root/x/below"', base);

              const watching = yield* watchDroppingActingAtReports(
                command,
                folder,
                [
                  ["rename", "file"],
                  ["change", "x"],
                ],
                "x/below/file",
                [
                  'fs.unlinkSync(at("x/below/file")); fs.mkdirSync(at("other")); fs.chmodSync(at("x"), 0);',
                ],
                'if ((fs.statSync(at("x")).mode & 0o777) === 0 && globalThis.wasLocked) fs.chmodSync(at("x"), 0o755); else { isDone = false; globalThis.wasLocked = (fs.statSync(at("x")).mode & 0o777) === 0; }',
                1
              );

              yield* watching.until(ready);

              yield* fs.writeFileString(`${folder}/x/below/file`, "");

              yield* watching.until("x/below/file");

              yield* watching.until("x/below/file");

              return watching.events;
            }).pipe(Effect.timeout("2 seconds"))
          );

          expect(
            events.filter((event) => event === "rename x/below/file").length
          ).toBeGreaterThan(1);
        })
      );

      it.live(
        "reports a folder made again after it was locked when a folder above it changes before the second look",
        Effect.fnUntraced(function* reportsRemade() {
          const events = yield* runTest(
            Effect.gen(function* act() {
              const fs = yield* FileSystem.FileSystem;
              const base = yield* fs.makeTempDirectoryScoped();
              const folder = `${base}/root`;

              yield* readableAtEnd(base);

              yield* run('mkdir -p "$1/root/a/p/x"', base);

              const watching = yield* watchDroppingActingAtReports(
                command,
                folder,
                [["rename", "x"]],
                "a/p/x",
                ["", 'fs.mkdirSync(at("a/p/x")); fs.chmodSync(at("a"), 0o700);']
              );

              yield* watching.until(ready);

              yield* run('chmod 000 "$1/a/p/x" && sleep 0.2', folder);

              yield* run('rmdir "$1/a/p/x"', folder);

              yield* run(afterSlowTimers, folder);

              yield* watching.until("end");

              return watching.events;
            }).pipe(Effect.timeout("2 seconds"))
          );

          expect(
            events.filter((event) => event === "rename a/p/x")
          ).toHaveLength(2);
        })
      );

      it.live(
        "follows a folder that was locked only while it began to follow it",
        Effect.fnUntraced(function* followsAfterShortLock() {
          const events = yield* runTest(
            Effect.gen(function* act() {
              const fs = yield* FileSystem.FileSystem;
              const base = yield* fs.makeTempDirectoryScoped();
              const folder = `${base}/root`;

              yield* readableAtEnd(base);

              yield* fs.makeDirectory(folder);

              const watching = yield* watchDroppingChangesActingAfterOpen(
                command,
                folder,
                'const x = process.argv[1] + "/x"; if ((fs.statSync(x).mode & 0o100) === 0) isDone = false; else { fs.chmodSync(x, 0); globalThis.isShut = true; }',
                'if (globalThis.isShut) fs.chmodSync(at("x"), 0o755); else isDone = false;'
              );

              yield* watching.until(ready);

              yield* run('umask 777 && mkdir "$1/x" && sleep 0.1', folder);

              yield* run('chmod 755 "$1/x" && sleep 0.2', folder);

              yield* run(
                'touch "$1/x/file" && sleep 0.05 && touch "$1/end"',
                folder
              );

              yield* watching.until("end");

              return watching.events;
            }).pipe(Effect.timeout("2 seconds"))
          );

          expect(events).toContain("rename x/file");
        })
      );

      it.live(
        "follows a folder made while the root was locked for a moment, when it had reached that folder",
        Effect.fnUntraced(function* followsBelowLockedRoot() {
          const events = yield* runTest(
            Effect.gen(function* act() {
              const fs = yield* FileSystem.FileSystem;
              const base = yield* fs.makeTempDirectoryScoped();
              const folder = `${base}/root`;

              yield* readableAtEnd(base);

              yield* run('mkdir -p "$1/root/x/below"', base);

              const watching = yield* watchDropping(
                command,
                folder,
                [["change", "root"]],
                "if (globalThis.wasLooked) fs.chmodSync(folder, 0o755); else { isDone = false; globalThis.wasLooked = true; }"
              );

              yield* watching.until(ready);

              process.kill(watching.pid, "SIGSTOP");

              yield* run('mkdir "$1/x/below/new" && chmod 600 "$1"', folder);

              process.kill(watching.pid, "SIGCONT");

              yield* run('sleep 0.2 && touch "$1/x/below/new/file"', folder);

              yield* run(afterSlowTimers, folder);

              yield* watching.until("end");

              return watching.events;
            }).pipe(Effect.timeout("2 seconds"))
          );

          expect(events).toContain("rename x/below/new/file");
        })
      );

      it.live(
        "reports a folder made again when the watcher noted its whole locked folder and not each name",
        Effect.fnUntraced(function* reportsAfterWholeNote() {
          const events = yield* runTest(
            Effect.gen(function* act() {
              const fs = yield* FileSystem.FileSystem;
              const base = yield* fs.makeTempDirectoryScoped();
              const folder = `${base}/root`;

              yield* readableAtEnd(base);

              yield* run('mkdir -p "$1/root/locked/p/x" "$1/root/other"', base);

              const watching = yield* watchDroppingActingAtReports(
                command,
                folder,
                [["rename", "x"]],
                "locked/p/x",
                [
                  [
                    'fs.mkdirSync(at("locked/p/x"));',
                    'fs.writeFileSync(at("other/file"), "");',
                    'for (let file = 1; file <= 300; file += 1) fs.writeFileSync(at("locked/p/" + file), "");',
                    'fs.chmodSync(at("locked"), 0);',
                  ].join(" "),
                ],
                "",
                1
              );

              yield* watching.until(ready);

              yield* fs.remove(`${folder}/locked/p/x`, { recursive: true });

              yield* watching.until("locked/p/300");

              yield* run('chmod 755 "$1/locked"', folder);

              yield* run(afterSlowTimers, folder);

              yield* watching.until("end");

              return watching.events;
            }).pipe(Effect.timeout("2 seconds"))
          );

          expect(
            events.filter((event) => event === "rename locked/p/x").length
          ).toBeGreaterThan(1);
        })
      );

      it.live(
        "reports a folder made again when it follows that folder before the second look",
        Effect.fnUntraced(function* reportsAfterRetry() {
          const events = yield* runTest(
            Effect.gen(function* act() {
              const fs = yield* FileSystem.FileSystem;
              const folder = yield* fs.makeTempDirectoryScoped();

              yield* readableAtEnd(folder);

              const watching = yield* watchDroppingActingAtReports(
                command,
                folder,
                [["rename", "x", 1, 2]],
                "x",
                ["", 'fs.mkdirSync(at("x"));']
              );

              yield* watching.until(ready);

              yield* fs.makeDirectory(`${folder}/x`, { mode: 0 });

              yield* watching.until("x");

              yield* run('sleep 0.01 && rmdir "$1/x"', folder);

              yield* run(afterSlowTimers, folder);

              yield* watching.until("end");

              return watching.events;
            }).pipe(Effect.timeout("2 seconds"))
          );

          expect(
            events.filter((event) => event === "rename x").length
          ).toBeGreaterThan(2);
        })
      );

      it.live(
        "looks at a locked folder again within a second, also when each look takes long",
        Effect.fnUntraced(function* looksWithinASecond() {
          const longest = yield* runTest(
            Effect.gen(function* writeWhileLocked() {
              const fs = yield* FileSystem.FileSystem;
              const folder = yield* fs.makeTempDirectoryScoped();

              yield* readableAtEnd(folder);

              yield* fs.makeDirectory(`${folder}/a`);

              const watching = yield* watchTellingLongestTimer(command, folder);

              yield* watching.until(ready);

              yield* run('chmod 311 "$1"', folder);

              yield* run(
                'cd "$1/a" && for i in $(seq 5); do touch "$i"; sleep 0.03; done; touch last end',
                folder
              );

              yield* watching.until("a/end");

              return watching.entries.at(-1);
            }).pipe(Effect.timeout("2 seconds"))
          );

          expect(longest).toBe("1000");
        })
      );

      it.live(
        "looks at few of the entries of a locked folder again at each event",
        Effect.fnUntraced(function* looksAtFew() {
          const timers = yield* runTest(
            Effect.gen(function* writeWhileLocked() {
              const fs = yield* FileSystem.FileSystem;
              const folder = yield* fs.makeTempDirectoryScoped();

              yield* readableAtEnd(folder);

              yield* fs.makeDirectory(`${folder}/a`);

              const watching = yield* watchTellingTimers(command, folder, 1);

              yield* watching.until(ready);

              yield* run('mkdir "$1/b"', folder);

              yield* watching.until("b");

              yield* run('sleep 0.03 && chmod 311 "$1"', folder);

              yield* run(
                'cd "$1/a" && for i in $(seq 50); do touch "$i"; sleep 0.01; done; touch last',
                folder
              );

              yield* watching.until("a/last");

              return Number(watching.entries.at(-1));
            }).pipe(Effect.timeout("4 seconds"))
          );

          expect(timers).toBeLessThan(400);
        })
      );

      it.live.skipIf(!canMountExt4)(
        "goes on when the root's namesake goes just before the second look, without birth times or the list of watches",
        Effect.fnUntraced(function* goesOnWithoutNamesake() {
          const events = yield* runTest(
            Effect.gen(function* removeBeforeSecondLook() {
              const folder = `${yield* withoutBirthTimes}/x`;

              yield* run('mkdir -p "$1/x"', folder);

              const watching = yield* watchWithoutListActingBeforeTimer(
                command,
                folder,
                'fs.rmdirSync(at("x"));'
              );

              yield* watching.until(ready);

              yield* run('chmod 700 "$1"', folder);

              yield* run(afterSlowTimers, folder);

              yield* watching.until("end");

              return watching.events;
            }).pipe(Effect.timeout("2 seconds"))
          );

          expect(events).toContain("rename x");
        })
      );
    });

    it.live(
      "reports each new folder once when a scan precedes its rename event",
      Effect.fnUntraced(function* reportsANewFolder() {
        const events = yield* runTest(
          Effect.gen(function* findBeforeEvent() {
            const fs = yield* FileSystem.FileSystem;
            const folder = yield* fs.makeTempDirectoryScoped();

            yield* fs.makeDirectory(`${folder}/x`);

            const watching = yield* watchWith([command], folder);

            yield* watching.until(ready);

            process.kill(watching.pid, "SIGSTOP");

            yield* run(
              'cd "$1" && chmod 755 . x && mkdir new x/new && touch end',
              folder
            );

            process.kill(watching.pid, "SIGCONT");

            yield* watching.until("end", "x/new");

            yield* run('sleep 0.05 && touch "$1/later"', folder);

            yield* watching.until("later");

            return watching.events;
          }).pipe(Effect.timeout("2 seconds"))
        );

        expect(events.filter((event) => event.endsWith("new"))).toStrictEqual([
          "rename new",
          "rename x/new",
        ]);
      })
    );

    it.live.each([
      {
        when: "the folder disappears after the watcher opens it",
        before: "mkdir x",
        act: "fs.rmdirSync(path);",
        after: "touch end",
        last: "end",
      },
      {
        when: "a scan finds the folder before its removal",
        before: "chmod 755 . && mkdir x",
        act: "fs.rmdirSync(path);",
        after: "touch end",
        last: "end",
      },
      {
        when: "the folder is replaced after the watcher opens it",
        before: "mkdir x",
        act: "fs.rmdirSync(path); fs.mkdirSync(path);",
        after: "touch x/file",
        last: "x/file",
      },
      {
        when: "the folder returns after the watcher finds it missing",
        before: "mkdir x && rmdir x",
        act: "fs.mkdirSync(path);",
        after: "touch x/file",
        last: "x/file",
      },
    ])(
      "reports changes when $when",
      Effect.fnUntraced(function* reportAfterOpen({
        before,
        act,
        after,
        last,
      }) {
        const events = yield* runTest(
          Effect.gen(function* changeDuringOpen() {
            const fs = yield* FileSystem.FileSystem;
            const folder = yield* fs.makeTempDirectoryScoped();
            const watching = yield* watchActingAfterOpen(command, folder, act);

            yield* watching.until(ready);

            process.kill(watching.pid, "SIGSTOP");

            yield* run(`cd "$1" && ${before}`, folder);

            process.kill(watching.pid, "SIGCONT");

            yield* watching.until("x");

            yield* run(`cd "$1" && sleep 0.05 && ${after}`, folder);

            yield* watching.until(last);

            return watching.events;
          }).pipe(Effect.timeout("2 seconds"))
        );

        expect(events).toContain(`rename ${last}`);

        expect(
          events.filter((event) => event === "rename x").length
        ).toBeGreaterThanOrEqual(2);
      })
    );

    it.live.skipIf(name !== "Bun")(
      "reports a namesake created inside an unreadable folder once on Bun",
      Effect.fnUntraced(function* reportsAnEntryNamed() {
        const events = yield* runTest(
          Effect.gen(function* makeNamesakeLocked() {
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

            yield* run('sleep 0.05 && mkdir "$1/a/a"', folder);

            yield* watching.until("a/a");

            yield* run('sleep 0.05 && touch "$1/end"', folder);

            yield* watching.until("end");

            return watching.events;
          }).pipe(Effect.timeout("2 seconds"))
        );

        expect(events.filter((event) => event === "rename a/a")).toStrictEqual([
          "rename a/a",
        ]);
      })
    );

    it.live.skipIf(name !== "Bun")(
      "reports a folder once when Bun can read it on retry",
      Effect.fnUntraced(function* reportsANewFolder() {
        const events = yield* runTest(
          Effect.gen(function* unlockOnceRefused() {
            const fs = yield* FileSystem.FileSystem;
            const folder = yield* fs.makeTempDirectoryScoped();

            const watching = yield* watchActingAfterOpen(
              command,
              folder,
              "fs.chmodSync(path, 0o755);"
            );

            yield* watching.until(ready);

            process.kill(watching.pid, "SIGSTOP");

            yield* run('cd "$1" && mkdir x && chmod 000 x', folder);

            process.kill(watching.pid, "SIGCONT");

            yield* watching.until("x");

            yield* run('cd "$1" && sleep 0.05 && touch x/file', folder);

            yield* watching.until("x/file");

            return watching.events;
          }).pipe(Effect.timeout("2 seconds"))
        );

        expect(events.filter((event) => event === "rename x")).toStrictEqual([
          "rename x",
        ]);
      })
    );

    it.live(
      "reports one final removal after repeated replacements of the root's namesake",
      Effect.fnUntraced(function* reportFinalRemoval() {
        const events = yield* runTest(
          Effect.gen(function* remakeNamesakeRightAfter() {
            const fs = yield* FileSystem.FileSystem;
            const folder = yield* fs.makeTempDirectoryScoped();

            yield* fs.makeDirectory(`${folder}/root/root`, { recursive: true });

            const watching = yield* watchWith([command], `${folder}/root`);

            yield* watching.until(ready);

            yield* run(
              'cd "$1/root" && for at in 1 2 3 4 5 6 7 8 9 10; do rmdir root && mkdir root && sleep 0.02; done; touch made',
              folder
            );

            yield* watching.until("made");

            const before = watching.events.length;

            yield* run(
              'cd "$1/root" && rmdir root && sleep 0.05 && touch end',
              folder
            );

            yield* watching.until("end");

            return watching.events.slice(before);
          }).pipe(Effect.timeout("2 seconds"))
        );

        expect(events.filter((event) => event === "rename root")).toStrictEqual(
          ["rename root"]
        );
      })
    );

    it.live.each(["000", "311", "644"])(
      "ends when its folder is made again with mode %s before it looks at the event",
      Effect.fnUntraced(function* endsWhenItsFolder(mode) {
        const ending = yield* runTest(
          Effect.gen(function* replaceRootLocked() {
            const fs = yield* FileSystem.FileSystem;
            const folder = yield* fs.makeTempDirectoryScoped();

            yield* Effect.addFinalizer(() =>
              Effect.ignore(run('chmod -R u+rwx "$1"', folder))
            );

            yield* fs.makeDirectory(`${folder}/root`);

            const watching = yield* watchWith([command], `${folder}/root`);

            yield* watching.until(ready);

            process.kill(watching.pid, "SIGSTOP");

            yield* run(
              `cd "$1" && rmdir root && mkdir root && chmod ${mode} root`,
              folder
            );

            process.kill(watching.pid, "SIGCONT");

            return {
              error: yield* watching.error,
              exitCode: yield* watching.exitCode,
            };
          }).pipe(Effect.timeout("2 seconds"))
        );

        expect(ending).toStrictEqual({
          error: "the folder is gone",
          exitCode: 1,
        });
      })
    );

    it.live.skipIf(name !== "Bun")(
      "looks again at what it noted below its folder when its folder, which has an entry of its own name, can be read again, on Bun",
      Effect.fnUntraced(function* looksAgainAtWhat() {
        const seen = yield* runTest(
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
      })
    );

    it.live.skipIf(name !== "Bun")(
      "reports no entry named like a folder it follows when that folder can only be passed through, on Bun",
      Effect.fnUntraced(function* reportsNoEntryNamed() {
        const events = yield* runTest(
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
      })
    );

    it.live.skipIf(name !== "Bun")(
      "reports an entry named like a folder at once when it cannot tell whether there is one, and none when it can tell there is none, on Bun",
      Effect.fnUntraced(function* reportsAnEntryNamed() {
        const events = yield* runTest(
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
      })
    );

    it.live.skipIf(name !== "Bun")(
      "reports an entry named like a folder whose folder above it could not read for 0.2 to 1.2 ms, on Bun",
      Effect.fnUntraced(function* reportsAnEntryNamed() {
        const folders = Array.from({ length: 12 }, (_, at) => `x${at}`);

        const seen = yield* runTest(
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
      })
    );

    it.live.skipIf(name !== "Bun")(
      "reports the removal of an entry named like its folder only once while it cannot read its folder, on Bun",
      Effect.fnUntraced(function* reportsTheRemovalOf() {
        const events = yield* runTest(
          Effect.gen(function* removeNamesakeOnce() {
            const fs = yield* FileSystem.FileSystem;
            const folder = yield* fs.makeTempDirectoryScoped();

            yield* Effect.addFinalizer(() =>
              Effect.ignore(run('chmod -R u+rwx "$1"', folder))
            );

            yield* fs.makeDirectory(`${folder}/root/root`, { recursive: true });

            const watching = yield* watchWith([command], `${folder}/root`);

            yield* watching.until(ready);

            process.kill(watching.pid, "SIGSTOP");

            yield* run('cd "$1" && chmod 311 root && rmdir root/root', folder);

            process.kill(watching.pid, "SIGCONT");

            yield* watching.until("root");

            yield* watching.until("root");

            yield* run('cd "$1" && chmod 755 root && touch root/end', folder);

            yield* watching.until("end");

            return watching.events;
          })
        );

        expect(events.filter((event) => event === "rename root")).toStrictEqual(
          ["rename root"]
        );
      })
    );

    it.live.skipIf(name !== "Bun")(
      "follows a new folder that it could not read at its events when the event of the chmod that gives the right back is dropped, on Bun",
      Effect.fnUntraced(function* followsANewFolder() {
        const folders = Array.from({ length: 12 }, (_, at) => `x${at}`);

        const seen = yield* runTest(
          Effect.gen(function* makeLockedDropUnlock() {
            const fs = yield* FileSystem.FileSystem;
            const folder = yield* fs.makeTempDirectoryScoped();

            yield* Effect.addFinalizer(() =>
              Effect.ignore(run('chmod -R u+rwx "$1"', folder))
            );

            const watching = yield* watchWith([command], folder);

            yield* watching.until(ready);

            yield* run(
              [
                'cd "$1" && perl -MTime::HiRes=time,usleep -e',
                `'my $at = 0; for my $x (@ARGV) { mkdir $x or die $!; chmod 0, $x or die $!; my $until = time + 0.0002 * ($at++ % 6 + 1); 1 while time < $until; chmod 0755, $x or die $!; usleep 20000 }'`,
                folders.join(" "),
              ].join(" "),
              folder
            );

            yield* run(
              ['cd "$1" && touch', ...folders.map((at) => `${at}/file`)].join(
                " "
              ),
              folder
            );

            return yield* watching.until(...folders.map((at) => `${at}/file`));
          }).pipe(Effect.timeout("4 seconds"))
        );

        expect(seen).toContain("x0/file");
      })
    );

    it.live.skipIf(name !== "Bun")(
      "follows a followed folder made again that it could not read at its events when the event of the chmod that gives the right back is dropped, on Bun",
      Effect.fnUntraced(function* followsAFollowedFolder() {
        const folders = Array.from({ length: 12 }, (_, at) => `x${at}`);

        const seen = yield* runTest(
          Effect.gen(function* remakeLockedDropUnlock() {
            const fs = yield* FileSystem.FileSystem;
            const folder = yield* fs.makeTempDirectoryScoped();

            yield* Effect.addFinalizer(() =>
              Effect.ignore(run('chmod -R u+rwx "$1"', folder))
            );

            const watching = yield* watchWith([command], folder);

            yield* watching.until(ready);

            yield* run(
              [
                'cd "$1" && perl -MTime::HiRes=time,usleep -e',
                `'my $at = 0; for my $x (@ARGV) { my $wait = 0.0001 * ($at % 4 + 1); my $gap = 0.0001 * (int($at++ / 4) % 3 + 1); mkdir $x or die $!; my $until = time + $wait; 1 while time < $until; rmdir $x or die $!; mkdir $x or die $!; chmod 0311, $x or die $!; $until = time + $gap; 1 while time < $until; chmod 0755, $x or die $!; usleep 20000 }'`,
                folders.join(" "),
              ].join(" "),
              folder
            );

            yield* run(
              ['cd "$1" && touch', ...folders.map((at) => `${at}/file`)].join(
                " "
              ),
              folder
            );

            return yield* watching.until(...folders.map((at) => `${at}/file`));
          }).pipe(Effect.timeout("4 seconds"))
        );

        expect(seen).toContain("x0/file");
      })
    );

    it.live.skipIf(name !== "Bun")(
      "reports the removal of an entry named like a folder that it saw made only while it could not read that folder, on Bun",
      Effect.fnUntraced(function* reportsTheRemovalOf() {
        const events = yield* runTest(
          Effect.gen(function* removeUnseenNamesake() {
            const fs = yield* FileSystem.FileSystem;
            const folder = yield* fs.makeTempDirectoryScoped();

            yield* Effect.addFinalizer(() =>
              Effect.ignore(run('chmod -R u+rwx "$1"', folder))
            );

            yield* fs.makeDirectory(`${folder}/a`);

            const watching = yield* watchWith([command], folder);

            yield* watching.until(ready);

            process.kill(watching.pid, "SIGSTOP");

            yield* run('cd "$1" && mkdir a/a && chmod 000 a', folder);

            process.kill(watching.pid, "SIGCONT");

            yield* watching.until("a/a");

            yield* watching.until("a/a");

            const before = watching.events.length;

            process.kill(watching.pid, "SIGSTOP");

            yield* run('cd "$1" && chmod 755 a && rmdir a/a', folder);

            process.kill(watching.pid, "SIGCONT");

            yield* run('touch "$1/end"', folder);

            yield* watching.until("end");

            return watching.events.slice(before);
          }).pipe(Effect.timeout("2 seconds"))
        );

        expect(events).toContain("rename a/a");
      })
    );

    it.live(
      "looks again at what it noted while a folder above its folder could not be passed through, at the next event after it can be",
      Effect.fnUntraced(function* looksAgainAtWhat() {
        const seen = yield* runTest(
          Effect.gen(function* barAboveRoot() {
            const fs = yield* FileSystem.FileSystem;
            const folder = yield* fs.makeTempDirectoryScoped();

            yield* Effect.addFinalizer(() =>
              Effect.ignore(run('chmod -R u+rwx "$1"', folder))
            );

            yield* fs.makeDirectory(`${folder}/root`);

            const { pid, until } = yield* watchWith(
              [command],
              `${folder}/root`
            );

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
      })
    );

    it.live(
      "reports what is in a folder that it could not look into, once it can",
      Effect.fnUntraced(function* reportsWhatIsIn() {
        const files = ["b/c/x/f", "b/c/x/z/f", "b/c/y/f", "b/c/y/z/f"];

        const seen = yield* runTest(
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
      })
    );

    it.live(
      "follows a folder named like its folder, made while it could not read the folders above",
      Effect.fnUntraced(function* followsAFolderNamed() {
        const seen = yield* runTest(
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
      })
    );

    it.live(
      "reports a file in a folder that it could not look at when the folder appeared",
      Effect.fnUntraced(function* reportsAFileIn() {
        const seen = yield* runTest(
          Effect.gen(function* appearInClosedFolder() {
            const fs = yield* FileSystem.FileSystem;
            const folder = yield* fs.makeTempDirectoryScoped();

            yield* fs.makeDirectory(`${folder}/parent`);

            const { pid, until } = yield* watchWith([command], folder);

            yield* until(ready);

            process.kill(pid, "SIGSTOP");

            yield* run(
              'cd "$1" && mkdir parent/new && chmod 000 parent',
              folder
            );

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
      })
    );

    it.live(
      "reports no path outside the folder when a command swaps the folder of a new folder for a link to /",
      Effect.fnUntraced(function* reportsNoPathOutside() {
        const seen = yield* runTest(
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
      })
    );

    it.live.skipIf(name === "Bun")(
      "reports an entry named like its folder that is gone again before the event comes, on Node.js",
      Effect.fnUntraced(function* reportsAnEntryNamed() {
        const seen = yield* runTest(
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
      })
    );

    it.live(
      "goes on when it cannot read its folder for a moment",
      Effect.fnUntraced(function* goesOnWhenIt() {
        const seen = yield* runTest(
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
      })
    );

    it.live.each([
      {
        code: "EACCES",
        passing: 0,
        refusedAtReady: 1,
        when: "it cannot read its list of watches",
      },
      {
        code: "EMFILE",
        passing: 1,
        refusedAtReady: 0,
        when: "reading its list of watches fails after it started",
      },
    ])(
      "goes on when it cannot pass through the folder above its folder at an event of its folder, also when $when",
      Effect.fnUntraced(function* goesOnWhenIt({
        code,
        passing,
        refusedAtReady,
      }) {
        const outcome = yield* runTest(
          Effect.gen(function* barAboveWithoutWatchList() {
            const fs = yield* FileSystem.FileSystem;
            const folder = yield* fs.makeTempDirectoryScoped();

            yield* Effect.addFinalizer(() =>
              Effect.ignore(run('chmod -R u+rwx "$1"', folder))
            );

            yield* fs.makeDirectory(`${folder}/above/root`, {
              recursive: true,
            });

            const { pid, refused, until } = yield* watchWithoutWatchList(
              command,
              `${folder}/above/root`,
              code,
              passing
            );

            yield* until(ready);

            const atReady = yield* refused;

            process.kill(pid, "SIGSTOP");

            yield* run(
              'cd "$1" && touch above/root && chmod 644 above',
              folder
            );

            process.kill(pid, "SIGCONT");

            yield* run(
              'cd "$1" && sleep 0.1 && chmod 755 above && touch above/root/end',
              folder
            );

            const seen = yield* until("end");

            return {
              atReady,
              last: seen.at(-1),
              refused: (yield* refused) > 0,
            };
          }).pipe(Effect.timeout("2 seconds"))
        );

        expect(outcome).toStrictEqual({
          atReady: refusedAtReady,
          last: "end",
          refused: true,
        });
      })
    );

    it.live(
      "starts and goes on when reading its list of watches fails with EPERM",
      Effect.fnUntraced(function* startsAndGoesOn() {
        const outcome = yield* runTest(
          Effect.gen(function* refuseWatchList() {
            const fs = yield* FileSystem.FileSystem;
            const folder = yield* fs.makeTempDirectoryScoped();

            const { refused, until } = yield* watchWithoutWatchList(
              command,
              folder,
              "EPERM",
              0
            );

            yield* until(ready);

            yield* run('touch "$1/file"', folder);

            const seen = yield* until("file");

            return { last: seen.at(-1), refused: (yield* refused) > 0 };
          }).pipe(Effect.timeout("2 seconds"))
        );

        expect(outcome).toStrictEqual({ last: "file", refused: true });
      })
    );

    it.live(
      "follows a folder made while it could not read its own folder",
      Effect.fnUntraced(function* followsAFolderMade() {
        const seen = yield* runTest(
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
      })
    );

    it.live.each([
      { blocked: '"$1"', name: "its own folder" },
      { blocked: '"$1/a"', name: "a folder above" },
    ])(
      "keeps following a folder when $name cannot be read for a moment",
      Effect.fnUntraced(function* keepsFollowingAFolder({ blocked }) {
        const seen = yield* runTest(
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
      })
    );

    it.live.skipIf(!canMountExt4)(
      "follows a folder made again with the same inode on a file system without birth times",
      Effect.fnUntraced(function* followsAFolderMade() {
        const { inodes, seen } = yield* runTest(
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
      })
    );

    it.live.skipIf(!canMountExt4 || name !== "Bun")(
      "reports no folder it follows again after it could not read its folder, on a file system without birth times, on Bun",
      Effect.fnUntraced(function* reportsNoFolderIt() {
        const seen = yield* runTest(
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
      })
    );

    it.live.skipIf(!canMountExt4 || name !== "Bun")(
      "reports the removal of an entry named like its folder while it cannot read its folder, on a file system without birth times, on Bun",
      Effect.fnUntraced(function* reportsTheRemovalOf() {
        const events = yield* runTest(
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
      })
    );

    it.live.skipIf(!canMountExt4)(
      "goes on after a change of its folder's attributes on a file system without birth times",
      Effect.fnUntraced(function* goesOnAfterA() {
        const seen = yield* runTest(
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
      })
    );

    it.live.skipIf(!canMountExt4 || name !== "Bun")(
      "goes on when an entry named like its folder is made while it cannot read its folder, on a file system without birth times, on Bun",
      Effect.fnUntraced(function* goesOnWhenAn() {
        const seen = yield* runTest(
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
      })
    );

    it.live.skipIf(!canMountExt4 || name !== "Bun")(
      "reports no folder it follows again after more events than it notes one by one, on a file system without birth times, on Bun",
      Effect.fnUntraced(function* reportsNoFolderIt() {
        const files = Array.from({ length: 300 }, (_, at) => `a/f${at}`);

        const events = yield* runTest(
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
      })
    );

    it.live.skipIf(!canMountExt4 || name !== "Bun")(
      "follows a folder made again with the same inode among more events than it notes one by one, on a file system without birth times, on Bun",
      Effect.fnUntraced(function* followsAFolderMade() {
        const files = Array.from({ length: 300 }, (_, at) => `a/f${at}`);

        const { inodes, seen } = yield* runTest(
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
      })
    );

    it.live.skipIf(!canMountExt4 || name !== "Bun")(
      "reports no folder it follows again at each change of that folder after it followed it anew, on a file system without birth times, on Bun",
      Effect.fnUntraced(function* reportsNoFolderIt() {
        const events = yield* runTest(
          Effect.gen(function* touchRefollowed() {
            const folder = yield* withoutBirthTimes;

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

            yield* run('touch "$1/a/settled"', folder);

            yield* watching.until("a/settled");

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
      })
    );

    it.live.skipIf(!canMountExt4 || name !== "Bun")(
      "goes on when an entry named like its folder is made while it can only read its folder, on a file system without birth times, on Bun",
      Effect.fnUntraced(function* goesOnWhenAn() {
        const seen = yield* runTest(
          Effect.gen(function* makeNamesakeBarred() {
            const folder = yield* withoutBirthTimes;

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
      })
    );

    it.live.skipIf(!canMountExt4 || name !== "Bun")(
      "reports an entry named like its folder that is made and removed before it looks at the event, and goes on, on a file system without birth times, on Bun",
      Effect.fnUntraced(function* reportsAnEntryNamed() {
        const events = yield* runTest(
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
      })
    );

    it.live.skipIf(!canMountExt4 || name !== "Bun")(
      "keeps following a folder it cannot read in a new folder that it followed again before it looked at that new folder once more, on a file system without birth times, on Bun",
      Effect.fnUntraced(function* keepsFollowingAFolder() {
        const folders = Array.from({ length: 12 }, (_, at) => `x${at}`);

        const seen = yield* runTest(
          Effect.gen(function* lockBelowRetried() {
            const fs = yield* FileSystem.FileSystem;
            const folder = yield* withoutBirthTimes;

            yield* Effect.addFinalizer(() =>
              Effect.ignore(run('chmod -R u+rwx "$1"', folder))
            );

            const { pid, until } = yield* watchWith([command], folder);

            yield* until(ready);

            for (const at of folders) {
              yield* fs.makeDirectory(`${folder}/../${at}/y`, {
                recursive: true,
              });

              yield* fs.chmod(`${folder}/../${at}`, 0o300);

              yield* fs.rename(`${folder}/../${at}`, `${folder}/${at}`);

              yield* until(at);

              yield* fs.chmod(`${folder}/${at}`, 0o700);

              yield* until(`${at}/y`);

              yield* fs.writeFileString(`${folder}/${at}/y/mark`, "");

              yield* until(`${at}/y/mark`);

              process.kill(pid, "SIGSTOP");

              yield* fs.chmod(`${folder}/${at}/y`, 0o300);

              process.kill(pid, "SIGCONT");
            }

            yield* run(
              ['cd "$1" && touch', ...folders.map((at) => `${at}/y/file`)].join(
                " "
              ),
              folder
            );

            return yield* until(...folders.map((at) => `${at}/y/file`));
          }).pipe(Effect.timeout("4 seconds"))
        );

        expect(seen).toContain("x0/y/file");
      })
    );

    it.live.skipIf(!canMountExt4 || name !== "Bun")(
      "goes on after the removal of an entry named like its folder while it cannot read its folder or its list of watches, on a file system without birth times, on Bun",
      Effect.fnUntraced(function* goesOnAfterThe() {
        const outcome = yield* runTest(
          Effect.gen(function* removeNamesakeWithoutWatchList() {
            const folder = yield* withoutBirthTimes;

            yield* Effect.addFinalizer(() =>
              Effect.ignore(run('chmod -R u+rwx "$1"', folder))
            );

            yield* run('mkdir "$1/watched"', folder);

            const watching = yield* watchWithoutWatchList(
              command,
              folder,
              "EACCES",
              0
            );

            yield* watching.until(ready);

            yield* run('chmod 311 "$1" && rmdir "$1/watched"', folder);

            yield* run('chmod 755 "$1" && touch "$1/end"', folder);

            yield* watching.until("end");

            return {
              removed: watching.events.includes("rename watched"),
              refused: (yield* watching.refused) > 0,
            };
          }).pipe(Effect.timeout("2 seconds"))
        );

        expect(outcome).toStrictEqual({ removed: true, refused: true });
      })
    );

    it.live.skipIf(!canMountExt4 || name !== "Bun")(
      "follows a folder made again with the same inode while it lost the events of the folder above and could not read it, on a file system without birth times, on Bun",
      Effect.fnUntraced(function* followsAFolderMade() {
        const { inodes, seen } = yield* runTest(
          Effect.gen(function* reuseInodeAfterOverflow() {
            const folder = yield* withoutBirthTimes;

            yield* Effect.addFinalizer(() =>
              Effect.ignore(run('chmod -R u+rwx "$1"', folder))
            );

            yield* run('mkdir -p "$1/p/sub"', folder);

            const { pid, until } = yield* watchWith([command], folder, 1);

            yield* until(ready);

            yield* run('mkdir "$1/b"', folder);

            yield* until("b");

            yield* run(fillInodes, folder);

            yield* run('rm "$1/../fill/0"', folder);

            process.kill(pid, "SIGSTOP");

            const reused = yield* run(
              [
                `cd "$1" && perl -e 'for (0..19999) { open my $f, ">", "p/f" or die $!; close $f; unlink "p/f" or die $! }' &&`,
                "touch ../fill/0 && stat -c %i p/sub && rm -rf p/sub && mkdir p/sub && stat -c %i p/sub &&",
                "chmod 311 p && rm ../fill/1 ../fill/2 ../fill/3",
              ].join(" "),
              folder
            );

            process.kill(pid, "SIGCONT");

            yield* run('touch "$1/mark"', folder);

            yield* until("mark");

            yield* run('sleep 0.05 && touch "$1/settled"', folder);

            yield* until("settled");

            yield* run('chmod 755 "$1/p" && touch "$1/p/sub/file"', folder);

            return {
              inodes: new Set(reused),
              seen: yield* until("p/sub/file"),
            };
          }).pipe(Effect.timeout("4 seconds"))
        );

        expect({ inodes: inodes.size, last: seen.at(-1) }).toStrictEqual({
          inodes: 1,
          last: "p/sub/file",
        });
      })
    );

    it.live.skipIf(!canMountExt4 || name !== "Bun")(
      "follows a folder made again with the same inode after a change of it and lost events while it could not read the folder above, on a file system without birth times, on Bun",
      Effect.fnUntraced(function* followsAFolderMade() {
        const { inodes, seen } = yield* runTest(
          Effect.gen(function* reuseInodeAfterChangeAndOverflow() {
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

            yield* run('rm "$1/../fill/0"', folder);

            process.kill(pid, "SIGSTOP");

            const reused = yield* run(
              [
                'cd "$1" && chmod 311 a && chmod 700 a/k &&',
                `perl -e 'for (0..19999) { open my $f, ">", "a/f" or die $!; close $f; unlink "a/f" or die $! }' &&`,
                "touch ../fill/0 && stat -c %i a/k && rm -rf a/k && mkdir a/k && stat -c %i a/k &&",
                "rm ../fill/1 ../fill/2 ../fill/3",
              ].join(" "),
              folder
            );

            process.kill(pid, "SIGCONT");

            yield* run('touch "$1/mark"', folder);

            yield* until("mark");

            yield* run('sleep 0.05 && touch "$1/settled"', folder);

            yield* until("settled");

            yield* run('chmod 755 "$1/a" && touch "$1/a/k/file"', folder);

            return {
              inodes: new Set(reused),
              seen: yield* until("a/k/file"),
            };
          }).pipe(Effect.timeout("4 seconds"))
        );

        expect({ inodes: inodes.size, last: seen.at(-1) }).toStrictEqual({
          inodes: 1,
          last: "a/k/file",
        });
      })
    );

    it.live.skipIf(!canMountExt4)(
      "ends when its folder is made again with the same inode on a file system without birth times",
      Effect.fnUntraced(function* endsWhenItsFolder() {
        const { error, inodes } = yield* runTest(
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
      })
    );

    it.live.skipIf(!canMountExt4 || name !== "Bun")(
      "ends when its folder is made again with the same inode and cannot be read, without its list of watches, on a file system without birth times, on Bun",
      Effect.fnUntraced(function* endsWhenItsFolder() {
        const { error, inodes } = yield* runTest(
          Effect.gen(function* reuseRootInodeLocked() {
            const folder = yield* withoutBirthTimes;

            yield* Effect.addFinalizer(() =>
              Effect.ignore(run('chmod -R u+rwx "$1"', folder))
            );

            const watching = yield* watchWithoutWatchList(
              command,
              folder,
              "EACCES",
              0
            );

            yield* watching.until(ready);

            yield* run(fillInodes, folder);

            process.kill(watching.pid, "SIGSTOP");

            const reused = yield* run(
              'stat -c %i "$1" && rm -rf "$1" && mkdir "$1" && chmod 000 "$1" && stat -c %i "$1"',
              folder
            );

            process.kill(watching.pid, "SIGCONT");

            return { error: yield* watching.error, inodes: new Set(reused) };
          }).pipe(Effect.timeout("2 seconds"))
        );

        expect({ error, inodes: inodes.size }).toStrictEqual({
          error: "the folder is gone",
          inodes: 1,
        });
      })
    );

    for (const { limit, text, value } of [
      { limit: "max_inotify_instances", text: "EMFILE", value: 0 },
      { limit: "max_inotify_watches", text: "ENOSPC", value: 1 },
    ]) {
      it.live.skipIf(!canLimitInotify)(
        `ends with ${text} before it is ready when the system refuses to watch one of the folders`,
        Effect.fnUntraced(function* endsBeforeReady() {
          const error = yield* runTest(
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
        })
      );
    }

    it.live.skipIf(!canLimitInotify)(
      "ends with ENOSPC when the system refuses to watch a folder that appears later",
      Effect.fnUntraced(function* endsWithEnospcWhen() {
        const error = yield* runTest(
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
      })
    );
  }
);
