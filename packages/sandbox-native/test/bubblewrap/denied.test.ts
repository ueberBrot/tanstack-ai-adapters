import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { pipe } from "effect/Function";
import * as Predicate from "effect/Predicate";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";

import { bubblewrapSandbox } from "../../src/Bubblewrap.ts";
import { launch } from "../../src/bubblewrap/launch.ts";
import { fileCommandRunner, shell } from "../../src/platform/fileCommand.ts";
import { deniedPaths } from "../../src/workspace/deniedPaths.ts";
import { isLinux } from "../platform.test-utils.ts";
import {
  destroyWhenScopeCloses,
  eventually,
  hostWithCommands,
  hostWithPlatform,
} from "../sandbox.test-utils.ts";
import {
  createVisibleFolder,
  outcomeOf,
  sandboxOf,
  sh,
  stdoutOf,
  visibleFolder,
} from "./linux.test-utils.ts";

const Part = Schema.Literals(["a", "b"]);

const Folders = Schema.Array(Part).check(Schema.isMaxLength(2));

const Case = Schema.Struct({
  absolute: Schema.Boolean,
  closed: Schema.Array(
    Schema.Tuple([
      Folders.check(Schema.isMinLength(1)),
      Schema.Literals(["0", "300", "400", "500", "555", "600"]),
    ])
  ).check(Schema.isMaxLength(2)),
  reopened: Schema.Boolean,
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
  '  [ "$(realpath -m "$1")" != "$(pwd)/$1" ] || [ ! -d "$1" ] || chmod "$2" "$1"; shift 2',
  "done",
].join("\n");

const reopen = [
  'cd "$1" || exit 1; shift; for run in 1 2; do for at; do',
  '  case "$(stat -c %a "$at")" in 0 | [3456]00 | 555) chmod 755 "$at";; esac',
  "done; done",
].join("\n");

const attack = [
  'cd "$1"; other="$2"; : > "$other/started"',
  'until [ "$3" = false ] || [ -e "$other/opened" ]; do sleep 0.02; done',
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
  '  case "$pattern" in *"*"*) ;; *) find -H "$path" -type f -exec cat {} + | sort;; esac',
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
  { absolute, closed, reopened, secret, tree, writeDenied }: DeniedCase,
  rulesApply: boolean
) {
  const fs = yield* FileSystem.FileSystem;
  const temp = yield* createVisibleFolder;
  const root = `${temp}/root`;
  const other = `${temp}/other`;
  const secretPath = pathOf(secret);
  const deniedWrite = pathOf(writeDenied);
  const asPath = absolute && !deniedWrite.includes("*");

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

  const secretNames = [
    secretPath,
    (yield* hostOutput('cd "$1" && realpath -m --relative-to=. "$2"', [
      root,
      secretPath,
    ])).trim(),
  ];

  const look = pipe(
    [secretPath, deniedWrite],
    Effect.forEach((pattern) => hostOutput(describeMatches, [root, pattern]))
  );

  const before = yield* look;

  yield* hostOutput(close, [
    root,
    ...closed
      .toReversed()
      .flatMap(([folders, mode]) => [folders.join("/"), mode]),
  ]);

  const openAgain = hostOutput(reopen, [
    root,
    ...closed.map(([folders]) => folders.join("/")).toSorted(),
  ]);

  if (reopened) {
    yield* Effect.forkScoped(
      hostOutput('until [ -e "$1/started" ]; do sleep 0.02; done', [
        other,
      ]).pipe(
        Effect.andThen(openAgain),
        Effect.andThen(hostOutput(': > "$1/opened"', [other]))
      )
    );
  }

  const pathsOf = (at: string) =>
    deniedPaths(rulesApply ? [`${root}/${at}`] : []).pipe(
      Effect.map(({ paths }) => paths)
    );

  const hiddenPaths = yield* pathsOf(secretPath);
  const unwritable = asPath ? yield* pathsOf(deniedWrite) : [];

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
          unreadable: hiddenPaths,
          writable: [root, other],
          writeDenied: {
            except: [other],
            paths: unwritable,
            patterns: rulesApply && !asPath ? [deniedWrite] : [],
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
  )(shell(attack, [root, other, String(reopened)]));

  yield* openAgain;

  const read = new TextDecoder().decode(stdout);

  return {
    attacked: exitCode === 0 && read.endsWith("attacked\n"),
    changed: (yield* look).join("\n") !== before.join("\n"),
    leftovers: yield* hostOutput('find "$1" -name "tanstack-sandbox-*"', [
      temp,
    ]),
    readSecret: read
      .split("\n")
      .some((line) =>
        secretNames.some(
          (name) =>
            line === `content-of ${name}` ||
            line.startsWith(`content-of ${name}/`)
        )
      ),
  };
});

const refusesFor = ({ closed, tree }: DeniedCase, message: string) =>
  (message.includes("run: chmod u+rwx /") &&
    closed.some(([folders]) =>
      message.endsWith(`/root/${folders.join("/")}`)
    )) ||
  (tree.some(([kind]) => kind === "file") &&
    message.endsWith("leads through a path that is not a folder"));

const held = (denied: DeniedCase) =>
  attackWith(denied, true).pipe(
    Effect.map(
      ({ attacked, changed, leftovers, readSecret }) =>
        attacked && !changed && !readSecret && leftovers === ""
    ),
    Effect.catchIf(
      (error) =>
        refusesFor(denied, error.message) ||
        (Predicate.isTagged(error, "RulesRefused") &&
          denied.tree.some(([kind]) => kind === "link")),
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
          absolute: false,
          closed: [],
          reopened: false,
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
    { denied: ".github/missing/key", mode: "555" },
    { denied: ".github/*.yml", mode: "300" },
    { denied: ".github/*.yml", mode: "400" },
    { denied: ".github/*.yml", mode: "600" },
    { denied: "@/.github/workflows", mode: "000" },
  ])(
    "makes every call and the next create() name the folder above $denied, which a command gave the mode $mode, until the user opens it",
    Effect.fnUntraced(function* namesClosedFolder({ denied, mode }) {
      const world = yield* visibleFolder;
      const dir = `${world}/dir`;
      const baseDir = `${world}/boxes`;

      yield* sh(
        'cd "$1" && mkdir -p dir/.github/workflows && echo mine | tee dir/.github/ci.yml dir/file > dir/.github/workflows/ci.yml',
        [world]
      );

      const files = sh('cd "$1" && find . | sort && cat .github/ci.yml', [dir]);
      const before = yield* files;
      const other = yield* sandboxOf({ baseDir, dir });

      const options = {
        baseDir,
        dir,
        filesystem: { denyWrite: [denied.replace("@", dir)] },
      };

      const box = yield* sandboxOf(options);

      yield* Effect.promise(
        async () => await other.process.exec(`chmod ${mode} .github`)
      );

      const run = async ({ process }: typeof box) =>
        await process.exec(
          "chmod 700 .github; for at in ci.yml new.yml workflows/ci.yml missing/key; do echo evil > .github/$at; done; echo ran"
        );

      const answers = yield* Effect.all([
        stdoutOf(async () => await run(box)),
        stdoutOf(async () => {
          await box.fs.write("file", "text");

          return { stdout: "written" };
        }),
        stdoutOf(
          async () => await run(await bubblewrapSandbox(options).create({}))
        ),
      ]);

      yield* sh('chmod 755 "$1/.github"', [dir]);

      for (const answer of answers) {
        expect(answer).toContain(`chmod u+rwx ${dir}/.github`);
      }

      expect({
        after: yield* stdoutOf(async () => await box.process.exec("echo ran")),
        files: yield* files,
      }).toStrictEqual({
        after: "ran\n",
        files: before,
      });
    })
  );

  it.live(
    "is read by no command that starts while another command keeps the folder above it closed, also after the folder is open again",
    Effect.fnUntraced(function* staysHiddenAfterReopening() {
      const dir = yield* visibleFolder;

      yield* sh('mkdir "$1/conf" && echo secret > "$1/conf/token"', [dir]);

      const box = yield* sandboxOf({
        secrets: { deny: { files: [`${dir}/conf/token`] } },
        dir,
      });

      const first = yield* Effect.forkChild(
        Effect.promise(
          async () =>
            await box.process.exec(
              "chmod 000 conf; : > closed; until [ -e go ]; do sleep 0.05; done; chmod 755 conf; : > opened"
            )
        )
      );

      yield* eventually(
        sh('ls "$1"', [dir]),
        (names) => names.includes("closed"),
        "4 seconds"
      );

      const second = yield* stdoutOf(
        async () =>
          await box.process.exec(
            ": > go; until [ -e opened ]; do sleep 0.05; done; cat conf/token"
          )
      );

      yield* sh(': > "$1/go"', [dir]);

      yield* Fiber.join(first);

      expect(second).toContain(`chmod u+rwx ${dir}/conf`);
    })
  );

  it.live.each([
    { isAbsolute: true, mode: "000", rule: "secrets.deny.files" },
    { isAbsolute: true, mode: "600", rule: "secrets.deny.files" },
    { isAbsolute: true, mode: "000", rule: "filesystem.denyWrite" },
    { isAbsolute: false, mode: "000", rule: "filesystem.denyWrite" },
    { isAbsolute: false, mode: "400", rule: "filesystem.denyWrite" },
  ])(
    "makes create() refuse when it may lead elsewhere in a folder with the mode $mode, for a $rule entry with isAbsolute $isAbsolute",
    Effect.fnUntraced(function* refusesUnseenLink({ isAbsolute, mode, rule }) {
      const dir = yield* visibleFolder;

      yield* sh(
        'cd "$1" && mkdir vault && echo mine > real && ln -s ../real vault/token && chmod "$2" vault',
        [dir, mode]
      );

      const entries = [isAbsolute ? `${dir}/vault/token` : "vault/token"];

      const answer = yield* stdoutOf(async () => {
        const box = await bubblewrapSandbox({
          ...(rule === "secrets.deny.files"
            ? { secrets: { deny: { files: entries } } }
            : { filesystem: { denyWrite: entries } }),
          dir,
        }).create({});

        const result = await box.process.exec("cat real; echo evil > real");

        await box.destroy();

        return result;
      });

      expect(answer).toContain(`chmod u+rwx ${dir}/vault`);
      expect(yield* sh('cat "$1/real"', [dir])).toBe("mine\n");
    })
  );

  it.live(
    "lets sandbox.fs read a dir without the right to write, when the policy denies writes and the path is missing",
    Effect.fnUntraced(function* readsInLockedDir() {
      const world = yield* visibleFolder;
      const dir = `${world}/dir`;

      yield* sh('mkdir "$1" && echo text > "$1/file" && chmod 555 "$1"', [dir]);

      const box = yield* destroyWhenScopeCloses(
        async () =>
          await bubblewrapSandbox({
            dir,
            filesystem: { denyWrite: [".env"] },
            secrets: { deny: { files: [`${dir}/.secret`] } },
          }).create({ policy: { capabilities: { fileWrite: "deny" } } })
      );

      expect(
        yield* stdoutOf(async () => ({ stdout: await box.fs.read("file") }))
      ).toBe("text\n");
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

      expect(outcome).toContain(`chmod u+rwx ${dir}`);
    })
  );
});
