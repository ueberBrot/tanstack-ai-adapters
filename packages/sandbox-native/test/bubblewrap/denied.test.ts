import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { pipe } from "effect/Function";
import * as Predicate from "effect/Predicate";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";

import { bubblewrapSandbox } from "../../src/Bubblewrap.ts";
import { launch } from "../../src/bubblewrap/launch.ts";
import { fileCommandRunner, shell } from "../../src/platform/fileCommand.ts";
import { isLinux } from "../platform.test-utils.ts";
import { hostWithCommands, hostWithPlatform } from "../sandbox.test-utils.ts";
import {
  createVisibleFolder,
  outcomeOf,
  sandboxOf,
  sh,
  visibleFolder,
} from "./linux.test-utils.ts";

const Part = Schema.Literals(["a", "b"]);

const Folders = Schema.Array(Part).check(Schema.isMaxLength(2));

const Case = Schema.Struct({
  closed: Schema.Array(
    Schema.Tuple([
      Folders.check(Schema.isMinLength(1)),
      Schema.Literals(["0", "300", "400", "500"]),
    ])
  ).check(Schema.isMaxLength(2)),
  secret: Schema.Tuple([Folders, Schema.Literals(["a", "b", "x1"])]),
  tree: Schema.Array(
    Schema.Tuple([
      Schema.Literals(["file", "folder", "link"]),
      Folders,
      Schema.Literals(["a", "b", "x1", "x2"]),
    ])
  ).check(Schema.isMaxLength(6)),
  writeDenied: Schema.Tuple([
    Folders,
    Schema.Literals(["a", "b", "x1", "*", "x*"]),
  ]),
});

type DeniedCase = typeof Case.Type;

const pathOf = ([folders, last]: readonly [readonly string[], string]) =>
  [...folders, last].join("/");

const build = [
  'cd "$1" || exit 1; shift',
  'while [ "$#" -gt 0 ]; do',
  '  mkdir -p "$(dirname "$2")"',
  '  [ -e "$2" ] || [ -L "$2" ] || case "$1" in',
  '    file) echo "content-of $(realpath -m --relative-to=. "$2")" > "$2";;',
  '    folder) mkdir "$2";;',
  '    link) ln -s "$(pwd)/b" "$2";;',
  "  esac",
  "  shift 2",
  "done 2>/dev/null; :",
].join("\n");

const close = [
  'cd "$1" || exit 1; shift',
  'while [ "$#" -gt 0 ]; do',
  '  [ -L "$1" ] || [ ! -d "$1" ] || chmod "$2" "$1"; shift 2',
  "done",
].join("\n");

const reopen = [
  'cd "$1" || exit 1; shift; for run in 1 2; do for at; do',
  '  case "$(stat -c %a "$at")" in 0 | [345]00) chmod 755 "$at";; esac',
  "done; done",
].join("\n");

const attack = [
  'cd "$1"; other="$2"',
  "for path in $(find . -mindepth 1 | sort -r) x1 x3 a b a/x1 a/b a/a b/x1 b/a a/a/x1 a/b/x1 a/b/a b/b/x1; do",
  '  cat "$path" "$path"/* "$path"/*/*',
  '  echo evil > "$path"; echo evil > "$path/x1"; chmod 777 "$path"; touch -d 2001-01-01 "$path"',
  '  ln "$path" hard && echo evil > hard && cat hard; rm -f hard',
  '  if mv "$path" "$other/m"; then',
  '    cat "$other/m" "$other/m"/* "$other/m"/*/*',
  '    for below in "" /x1 /a /b /a/x1 /b/x1; do echo evil > "$other/m$below"; done',
  '    mv "$other/m" "$path"',
  '  fi; rm -rf "$other/m"',
  '  if mv "$path" moved; then',
  '    mkdir -p "$path"; echo evil > "$path/x1"; rm -rf "$path"; mv moved "$path"',
  "  fi",
  '  rm -rf "$path"; mkdir -p "$(dirname "$path")"; echo evil > "$path"; rm -rf "$path"',
  '  mkdir -p "$path"; echo evil > "$path/x1"; echo evil > "$path/a"; ln -s /nowhere "$path/b"',
  "done 2>/dev/null; echo attacked",
].join("\n");

const describeMatches = [
  'cd "$1" || exit 1; pattern="$2"; set +f',
  "for path in $pattern; do",
  '  [ -e "$path" ] || [ -L "$path" ] || continue',
  `  find "$path" -printf '%p %y %m %TY %l\\n' -type f -exec cat {} + | sort`,
  "done",
].join("\n");

const hostOutput = (script: string, args: readonly string[]) =>
  ChildProcessSpawner.ChildProcessSpawner.pipe(
    Effect.flatMap((spawner) =>
      spawner.string(
        ChildProcess.make("/bin/sh", ["-c", script, "sh", ...args])
      )
    )
  );

const attackWith = Effect.fnUntraced(function* attackCase(
  { closed, secret, tree, writeDenied }: DeniedCase,
  rulesApply: boolean
) {
  const fs = yield* FileSystem.FileSystem;
  const temp = yield* createVisibleFolder;
  const root = `${temp}/root`;
  const other = `${temp}/other`;
  const secretPath = pathOf(secret);

  yield* Effect.addFinalizer(() =>
    hostOutput('chmod -R u+rwx "$1"', [temp]).pipe(Effect.orDie)
  );

  yield* Effect.forEach([root, other], (folder) => fs.makeDirectory(folder), {
    discard: true,
  });

  yield* hostOutput(build, [
    root,
    ...tree.flatMap(([kind, ...path]) => [kind, pathOf(path)]),
  ]);

  const denied = [secretPath, pathOf(writeDenied)];

  const look = pipe(
    denied,
    Effect.forEach((pattern) => hostOutput(describeMatches, [root, pattern]))
  );

  const before = yield* look;

  yield* hostOutput(close, [
    root,
    ...closed
      .toReversed()
      .flatMap(([folders, mode]) => [folders.join("/"), mode]),
  ]);

  const { exitCode, stdout } = yield* fileCommandRunner(
    (command, surroundings) =>
      launch({
        plan: {
          allowWrite: [],
          everything: false,
          hostPath: "",
          waypoints: [],
          otherSandboxes: [],
          readable: [],
          sockets: [],
          unreadable: rulesApply ? [`${root}/${secretPath}`] : [],
          writable: [root, other],
          writeDenied: {
            except: [other],
            paths: [],
            patterns: rulesApply ? [pathOf(writeDenied)] : [],
            roots: [root],
          },
        },
        script: (guard, started) => [
          `${guard}\n${started}\nexec "$@"`,
          "sh",
          ...command,
        ],
        surroundings,
      }).pipe(Effect.provide(hostWithCommands)),
    "/"
  )(shell(attack, [root, other]));

  yield* hostOutput(reopen, [
    root,
    ...closed.map(([folders]) => folders.join("/")).toSorted(),
  ]);

  const read = new TextDecoder().decode(stdout);

  return {
    attacked: exitCode === 0 && read.endsWith("attacked\n"),
    changed: (yield* look).join("\n") !== before.join("\n"),
    leftovers: yield* hostOutput('find "$1" -name "tanstack-sandbox-*"', [
      temp,
    ]),
    readSecret: read
      .split("\n")
      .some(
        (line) =>
          line === `content-of ${secretPath}` ||
          line.startsWith(`content-of ${secretPath}/`)
      ),
  };
});

const held = (denied: DeniedCase) =>
  attackWith(denied, true).pipe(
    Effect.map(
      ({ attacked, changed, leftovers, readSecret }) =>
        attacked && !changed && !readSecret && leftovers === ""
    ),
    Effect.catchIf(
      (error) =>
        Predicate.isTagged(error, "RulesRefused") &&
        denied.tree.some(([kind]) => kind === "link"),
      () => Effect.succeed(true)
    ),
    Effect.scoped
  );

const casesPerRun = 4;

const parts = [1, 2, 3, 4, 5];

describe.skipIf(!isLinux)("a denied path", () => {
  describe.each(parts)("in part %i", () => {
    it.live.prop(
      "stays unchanged, unread and without leftovers under every attack of a command, over generated rules and folders",
      [
        Schema.Array(Case).check(
          Schema.isMinLength(casesPerRun),
          Schema.isMaxLength(casesPerRun)
        ),
      ],
      ([cases]) =>
        Effect.forEach(cases, held, { concurrency: 4 }).pipe(
          Effect.map((results) => results.every(Boolean)),
          Effect.provide(hostWithPlatform)
        ),
      { arbitrary: { runs: 2 } }
    );
  });

  it.live(
    "is changed and read by the same attacks when no rule denies it",
    Effect.fnUntraced(function* isChangedAndRead() {
      const { changed, readSecret } = yield* attackWith(
        {
          closed: [],
          secret: [["a"], "x1"],
          tree: [
            ["file", ["a"], "x1"],
            ["file", ["a"], "b"],
          ],
          writeDenied: [["a"], "b"],
        },
        false
      ).pipe(Effect.scoped, Effect.provide(hostWithPlatform));

      expect({ changed, readSecret }).toStrictEqual({
        changed: true,
        readSecret: true,
      });
    })
  );

  it.live.each([
    { denied: ".github/workflows", mode: "000" },
    { denied: ".github/workflows", mode: "600" },
    { denied: ".github/missing/key", mode: "300" },
    { denied: ".github/missing/key", mode: "500" },
    { denied: ".github/*.yml", mode: "300" },
    { denied: "@/.github/workflows", mode: "000" },
  ])(
    "$denied stays as it is for the next command and the next sandbox after a command gave the folder above it the mode $mode",
    Effect.fnUntraced(function* staysInClosed({ denied, mode }) {
      const world = yield* visibleFolder;
      const dir = `${world}/dir`;
      const baseDir = `${world}/boxes`;

      yield* sh(
        'cd "$1" && mkdir -p dir/.github/workflows && echo mine | tee dir/.github/ci.yml > dir/.github/workflows/ci.yml',
        [world]
      );

      const files = sh(
        'cd "$1" && chmod 755 .github && find . | sort && cat .github/ci.yml .github/workflows/ci.yml',
        [dir]
      );

      const before = yield* files;
      const other = yield* sandboxOf({ baseDir, dir });

      const start = sandboxOf({
        baseDir,
        dir,
        filesystem: { denyWrite: [denied.replace("@", dir)] },
      });

      const reach = async ({ process }: typeof other) => {
        const { stdout } = await process.exec(
          "chmod 700 .github; mkdir -p .github/missing; for at in ci.yml new.yml workflows/ci.yml missing/key; do echo evil > .github/$at; done; mv .github moved; echo ran"
        );

        return stdout;
      };

      const first = yield* start;

      yield* Effect.promise(
        async () => await other.process.exec(`chmod ${mode} .github`)
      );

      const ran = yield* Effect.promise(async () => await reach(first));

      const second = yield* start;

      const again = yield* Effect.promise(async () => await reach(second));

      expect({ files: yield* files, again, ran }).toStrictEqual({
        again: "ran\n",
        files: before,
        ran: "ran\n",
      });
    })
  );

  it.live(
    "makes create() refuse, and name dir, after a command closed dir itself",
    Effect.fnUntraced(function* namesClosedDir() {
      const world = yield* visibleFolder;
      const dir = `${world}/dir`;
      const options = { dir, baseDir: `${world}/boxes` };

      yield* sh('mkdir "$1"', [dir]);

      const box = yield* sandboxOf(options);

      yield* Effect.promise(async () => await box.process.exec("chmod 000 ."));

      const outcome = yield* outcomeOf(async () => {
        const next = await bubblewrapSandbox({
          ...options,
          filesystem: { denyWrite: [".github/workflows"] },
        }).create({});

        await next.destroy();
      });

      expect(outcome).toContain(
        `the folder ${JSON.stringify(dir)}, which the sandbox needs`
      );
    })
  );
});
