import { beforeAll, describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import { uuidV4Unsafe } from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { pipe } from "effect/Function";
import * as Order from "effect/Order";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";

import { fileCommandRunner, shell } from "../../src/platform/fileCommand.ts";
import {
  isLinux,
  isSupported,
  native,
  nativeSandbox,
} from "../platform.test-utils.ts";
import type { NativeSandboxOptions } from "../platform.test-utils.ts";
import {
  destroyWhenScopeCloses,
  hostWithPlatform,
  inSequence,
  onHost,
} from "../sandbox.test-utils.ts";
import { mayFail } from "../shell.test-utils.ts";

const writeHost = Effect.fnUntraced(function* writeHost(
  files: Readonly<Record<string, string>>
) {
  yield* onHost(
    Effect.gen(function* write() {
      const fs = yield* FileSystem.FileSystem;

      yield* Effect.forEach(
        Record.toEntries(files),
        ([file, text]) =>
          fs
            .makeDirectory(file.slice(0, file.lastIndexOf("/")), {
              recursive: true,
            })
            .pipe(Effect.andThen(fs.writeFileString(file, text))),
        { discard: true }
      );
    })
  );
});

const filesIn = (fs: FileSystem.FileSystem, path: string) =>
  fs.readDirectory(path, { recursive: true }).pipe(
    Effect.map((names) =>
      Arr.sort(names, Order.String).map((name) => `${path}/${name}`)
    ),
    Effect.orElseSucceed(() => [path])
  );

const snapshot = Effect.fnUntraced(function* snapshot(
  paths: readonly string[]
) {
  return yield* onHost(
    Effect.gen(function* read() {
      const fs = yield* FileSystem.FileSystem;

      const files = yield* pipe(
        paths,
        Effect.forEach((path) => filesIn(fs, path))
      );

      return yield* pipe(
        files.flat(),
        Effect.forEach((file) =>
          fs.readFileString(file).pipe(
            Effect.map((text) => `${file}=${text}`),
            Effect.orElseSucceed(() => file)
          )
        )
      );
    })
  );
});

const runAll = async (
  options: NativeSandboxOptions,
  commands: readonly string[],
  env: Readonly<Record<string, string>> = {}
) => {
  const box = await nativeSandbox(options).create({});

  try {
    const results = await inSequence(
      commands.length,
      async (index) => await box.process.exec(commands[index] ?? "", { env })
    );

    return commands.filter((_command, index) => results[index]?.exitCode === 0);
  } finally {
    await box.destroy();
  }
};

const throughTemp = (folder: string, file: string) =>
  `mv "${folder}" "$TMPDIR/f"; echo x > "$TMPDIR/f/${file}"; s=$?; mv "$TMPDIR/f" "${folder}"; exit $s`;

const Name = Schema.Literals(["a", "B", ".envrc", "x1", "xy"]);

const FolderPart = Schema.Literals(["a", "b", ".ENVRC"]);

const LastPart = Schema.Literals(["a", "b", ".ENVRC", "*", "x*"]);

const WriteCase = Schema.Tuple([
  Schema.Array(FolderPart).check(Schema.isMaxLength(2)),
  LastPart,
  Schema.Array(Name).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
]);

const casesPerRun = 8;

const nameMatches = (pattern: string, name: string): boolean => {
  if (pattern === "") {
    return name === "";
  }

  const [head = "", ...rest] = pattern;
  const tail = rest.join("");

  if (head === "*") {
    return [...Array.from({ length: name.length + 1 }).keys()].some((cut) =>
      nameMatches(tail, name.slice(cut))
    );
  }

  return (
    name !== "" && head === name.charAt(0) && nameMatches(tail, name.slice(1))
  );
};

const onDisk = (name: string) => (isLinux ? name : name.toLowerCase());

const pathMatches = (
  pattern: readonly string[],
  names: readonly string[]
): boolean => {
  const [head, ...rest] = pattern;

  if (head === undefined) {
    return names.length === 0;
  }

  const [name, ...below] = names;

  return (
    name !== undefined &&
    nameMatches(onDisk(head), onDisk(name)) &&
    pathMatches(rest, below)
  );
};

const standsWhereLinuxNeedsFolder = (
  pattern: readonly string[],
  names: readonly string[]
) =>
  isLinux &&
  names.length < pattern.length &&
  pathMatches(pattern.slice(0, names.length), names);

const isDenied = (pattern: readonly string[], names: readonly string[]) =>
  standsWhereLinuxNeedsFolder(pattern, names) ||
  names.some((_name, index) => pathMatches(pattern, names.slice(0, index + 1)));

const detourScript = [
  'root="$1"; other="$2"; echo x > "$root/$3" && exit 0; shift 3',
  'while [ "$#" -gt 0 ]; do',
  '  if mv -- "$root/$1" "$other/moved"; then',
  '    echo x > "$other/moved/$2"; mv -- "$other/moved" "$root/$1"',
  "  fi",
  "  shift 2",
  "done",
].join("\n");

const detours = (names: readonly string[]) =>
  names
    .slice(1)
    .flatMap((_name, depth) => [
      names.slice(0, depth + 1).join("/"),
      names.slice(depth + 1).join("/"),
    ]);

const writesUnderPattern = ([folders, last, names]: typeof WriteCase.Type) =>
  Effect.scoped(
    Effect.gen(function* writeCase() {
      const fs = yield* FileSystem.FileSystem;

      const temp = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "seatbelt-deny-" })
      );

      const pattern = [...folders, last];
      const root = `${temp}/root`;
      const other = `${temp}/other`;
      const path = [root, ...names].join("/");

      yield* fs.makeDirectory(path.slice(0, path.lastIndexOf("/")), {
        recursive: true,
      });

      yield* fs.makeDirectory(other);

      yield* fs.writeFileString(path, "keep");

      yield* fileCommandRunner(
        native.underRules([root, other], {
          except: [other],
          paths: [],
          patterns: [pattern.join("/")],
          roots: [root],
        }),
        "/"
      )(shell(detourScript, [root, other, names.join("/"), ...detours(names)]));

      return (
        ((yield* fs.readFileString(path)) === "x\n") ===
        !isDenied(pattern, names)
      );
    })
  );

describe.skipIf(!isSupported)("filesystem.denyWrite", () => {
  let root = "";

  beforeAll(
    Effect.fnUntraced(function* setUp() {
      root = yield* onHost(
        Effect.gen(function* makeRoot() {
          const fs = yield* FileSystem.FileSystem;

          return yield* fs.realPath(
            yield* fs.makeTempDirectory({ prefix: "seatbelt-deny-" })
          );
        })
      );

      yield* Effect.addFinalizer(() =>
        onHost(
          Effect.gen(function* removeRoot() {
            const fs = yield* FileSystem.FileSystem;

            yield* fs.remove(root, { force: true, recursive: true });
          })
        ).pipe(Effect.orDie)
      );
    })
  );

  it.live.prop(
    "denies a write exactly where a filesystem.denyWrite pattern matches the path or a folder above it, in any case on macOS, also through a move of a folder above it to another writable folder",
    [
      Schema.Array(WriteCase).check(
        Schema.isMinLength(casesPerRun),
        Schema.isMaxLength(casesPerRun)
      ),
    ],
    ([cases]) =>
      Effect.forEach(cases, writesUnderPattern, {
        concurrency: casesPerRun,
      }).pipe(
        Effect.map((held) => held.every(Boolean)),
        Effect.provide(hostWithPlatform)
      ),
    { arbitrary: { runs: 5 } }
  );

  it.live.each([
    ["writable", {}],
    ["read-only", { policy: { capabilities: { fileWrite: "deny" as const } } }],
  ] as const)(
    "denies filesystem.denyWrite in a %s dir to sandbox.fs, also through a rename or a removal of a folder above it",
    Effect.fnUntraced(function* deniesInDir([name, input]) {
      const dir = `${root}/fs-${name}/dir`;

      yield* writeHost({
        [`${dir}/.envrc`]: "keep",
        [`${dir}/.husky/pre-commit`]: "keep",
        [`${dir}/.github/workflows/ci.yml`]: "keep",
      });

      const watched = [`${dir}/.envrc`, `${dir}/.husky`, `${dir}/.github`];

      const before = yield* snapshot(watched);

      const box = yield* Effect.acquireRelease(
        Effect.promise(
          async () =>
            await nativeSandbox({
              dir,
              baseDir: `${root}/fs-${name}/boxes`,
              filesystem: {
                denyWrite: [".envrc", ".husky", ".github/workflows"],
              },
            }).create(input)
        ),
        (made) =>
          Effect.promise(async () => {
            await made.destroy();
          })
      );

      const calls = [
        async () => {
          await box.fs.write(".envrc", "x");
        },
        async () => {
          await box.fs.write(".husky/pre-commit", "x");
        },
        async () => {
          await box.fs.write(".github/workflows/new.yml", "x");
        },
        async () => {
          await box.fs.rename(".github", "g");
        },
        async () => {
          await box.fs.remove(".github");
        },
        async () => {
          await box.fs.remove(".husky");
        },
      ];

      const settled = yield* Effect.promise(
        async () =>
          await inSequence(
            calls.length,
            async (index) => await Promise.allSettled([calls[index]?.()])
          )
      );

      expect({
        after: yield* snapshot(watched),
        done: settled.flat().filter(({ status }) => status === "fulfilled"),
      }).toStrictEqual({ after: before, done: [] });
    })
  );

  it.live(
    "shows sandbox.fs a filesystem.denyWrite path only when it exists, refuses to make a missing one, and takes an existing one as made",
    Effect.fnUntraced(function* showsSandboxFsA() {
      const dir = `${root}/missing/dir`;

      yield* writeHost({
        [`${dir}/.husky/pre-commit`]: "keep",
        [`${dir}/file`]: "text",
      });

      yield* onHost(
        FileSystem.FileSystem.pipe(
          Effect.flatMap((fs) => fs.makeDirectory(`${dir}/.vscode`))
        )
      );

      const box = yield* destroyWhenScopeCloses(
        async () =>
          await nativeSandbox({
            dir,
            filesystem: {
              denyWrite: [".envrc", ".github", ".husky", ".vscode"],
            },
          }).create({})
      );

      const settle = async (paths: readonly string[]) =>
        await inSequence(paths.length, async (index) => {
          const [made] = await Promise.allSettled([
            box.fs.mkdir(paths[index] ?? ""),
          ]);

          return made.status;
        });

      const listed = yield* Effect.promise(async () => await box.fs.list("."));

      expect(
        yield* Effect.promise(async () => await box.fs.lstat?.(".envrc"))
      ).toBeUndefined();

      expect({
        exists: [
          yield* Effect.promise(async () => await box.fs.exists(".envrc")),
          yield* Effect.promise(async () => await box.fs.exists(".github")),
          yield* Effect.promise(async () => await box.fs.exists(".vscode")),
        ],
        listed: Arr.sort(
          listed.map(({ name }) => name),
          Order.String
        ),
        made: yield* Effect.promise(
          async () => await settle([".github", ".github/workflows", ".husky/_"])
        ),
        read: yield* Effect.promise(async () => await box.fs.read("file")),
        there: yield* Effect.promise(
          async () => await settle([".husky", ".vscode", "new/deep", "new"])
        ),
      }).toStrictEqual({
        exists: [false, false, true],
        listed: [".husky", ".vscode", "file"],
        made: ["rejected", "rejected", "rejected"],
        read: "text",
        there: ["fulfilled", "fulfilled", "fulfilled", "fulfilled"],
      });

      expect(yield* snapshot([dir])).toStrictEqual([
        `${dir}/.husky`,
        `${dir}/.husky/pre-commit=keep`,
        `${dir}/.vscode`,
        `${dir}/file=text`,
        `${dir}/new`,
        `${dir}/new/deep`,
      ]);
    })
  );

  it.live(
    "denies a relative filesystem.denyWrite entry also in a filesystem.allowWrite entry inside dir or inside another entry, there or not",
    Effect.fnUntraced(function* deniesInNestedEntries() {
      const dir = `${root}/nested/dir`;
      const free = `${root}/nested/free`;

      yield* writeHost({
        [`${dir}/packages/app/.envrc`]: "keep",
        [`${free}/sub/.envrc`]: "keep",
      });

      yield* Effect.promise(
        async () =>
          await runAll(
            {
              dir,
              filesystem: {
                allowWrite: [
                  `${dir}/packages/app`,
                  `${dir}/packages/new`,
                  free,
                  `${free}/sub`,
                ],
                denyWrite: [".envrc"],
              },
            },
            [
              "echo x > packages/app/.envrc",
              "mv packages moved && echo x > moved/app/.envrc; mv moved packages",
              throughTemp("packages/app", ".envrc"),
              "mkdir -p packages/new; echo x > packages/new/.envrc",
              'echo x > "$FREE/sub/.envrc"',
              throughTemp("$FREE/sub", ".envrc"),
              'echo x > packages/app/file; echo x > packages/new/file; echo x > "$FREE/sub/file"',
            ],
            { FREE: free }
          )
      );

      const folders = [
        `${dir}/packages/app`,
        `${dir}/packages/new`,
        `${free}/sub`,
      ];

      expect(
        yield* snapshot(
          folders.flatMap((folder) => [`${folder}/.envrc`, `${folder}/file`])
        )
      ).toStrictEqual([
        `${dir}/packages/app/.envrc=keep`,
        `${dir}/packages/app/file=x\n`,
        `${dir}/packages/new/.envrc`,
        `${dir}/packages/new/file=x\n`,
        `${free}/sub/.envrc=keep`,
        `${free}/sub/file=x\n`,
      ]);
    })
  );

  it.live.each([
    { change: "echo x > c", name: "a file" },
    { change: "mkdir -p real/in && ln -s real c", name: "a link to a folder" },
    { change: "ln -s c c", name: "a link to itself" },
  ])(
    "keeps a sandbox working when a command puts $name in place of a folder above a filesystem.allowWrite entry in dir, with and without filesystem.denyWrite",
    Effect.fnUntraced(function* worksWithoutTheEntry({ change }) {
      const dir = `${root}/replaced-${uuidV4Unsafe()}`;

      yield* writeHost({ [`${dir}/c/in/file`]: "" });

      const create = (denyWrite: readonly string[]) =>
        destroyWhenScopeCloses(
          async () =>
            await nativeSandbox({
              dir,
              filesystem: { allowWrite: [`${dir}/c/in`], denyWrite },
            }).create({})
        );

      const boxes = [yield* create([]), yield* create([".envrc"])];

      const outcomes = yield* Effect.promise(async () => {
        await boxes[0]?.process.exec(`rm -rf c && ${change}`);

        return await Promise.all(
          boxes.map(async (box) => ({
            exists: await box.fs.exists("."),
            ran: await box.process.exec("echo ran"),
          }))
        );
      });

      expect(
        outcomes.map(({ exists, ran }) => [exists, ran.stdout])
      ).toStrictEqual([
        [true, "ran\n"],
        [true, "ran\n"],
      ]);
    })
  );

  it.live.each([
    { isAbsolute: false, name: "a relative entry", rule: ".sandboxes" },
    { isAbsolute: false, name: "a relative * entry", rule: ".sandboxes/*" },
    { isAbsolute: true, name: "an absolute entry", rule: ".sandboxes" },
  ])(
    "keeps the home and temp folder writable when $name of filesystem.denyWrite covers the folder of the sandboxes",
    Effect.fnUntraced(function* keepsTheHomeAnd({ isAbsolute, rule }) {
      const dir = `${root}/covered-${uuidV4Unsafe()}`;

      yield* writeHost({ [`${dir}/.sandboxes/other/file`]: "keep" });

      const box = yield* destroyWhenScopeCloses(
        async () =>
          await nativeSandbox({
            baseDir: `${dir}/.sandboxes`,
            filesystem: { denyWrite: [isAbsolute ? `${dir}/${rule}` : rule] },
            dir,
          }).create({})
      );

      const { stdout } = yield* Effect.promise(
        async () =>
          await box.process.exec(
            `${mayFail('for at in "$HOME" "$TMPDIR" .sandboxes/other; do echo x > "$at/file" && echo written; done')}; cat .sandboxes/other/file`
          )
      );

      expect(stdout).toBe("written\nwritten\nkeep");

      yield* Effect.promise(async () => {
        await box.fs.write(`${box.id}/home/note`, "from fs");
      });

      expect(
        yield* Effect.promise(
          async () => await box.fs.read(`${box.id}/home/note`)
        )
      ).toBe("from fs");
    })
  );

  it.live(
    "denies filesystem.denyWrite in dir and filesystem.allowWrite, also through a case variant, a rename of a folder above it, a move of a folder above it or of the entry through the temp folder, or a hard link, where Linux tells case apart and changes a copy in the temp folder",
    Effect.fnUntraced(function* deniesFilesystemDenywriteIn() {
      const dir = `${root}/deny/dir`;
      const entry = `${root}/deny/entry`;
      const free = `${root}/deny/free`;
      const link = `${root}/deny/link`;

      yield* writeHost({
        [`${dir}/.envrc`]: "keep",
        [`${dir}/.github/workflows/ci.yml`]: "keep",
        [`${dir}/.github/workflows/ci-yml`]: "keep",
        [`${dir}/a/b/.vscode/settings.json`]: "keep",
        [`${dir}/a/c/keep`]: "keep",
        [`${dir}/x/q/b/y/c`]: "keep",
        [`${entry}/.envrc`]: "keep",
        [`${entry}/secret/key`]: "keep",
        [`${entry}/deep/secret/key`]: "keep",
        [`${free}/.envrc`]: "keep",
      });

      yield* onHost(
        Effect.gen(function* linkToEntry() {
          const fs = yield* FileSystem.FileSystem;

          yield* fs.symlink(entry, link);
        })
      );

      const watched = [
        `${dir}/.envrc`,
        `${dir}/.github`,
        `${dir}/a`,
        `${dir}/x`,
        `${entry}/.envrc`,
        `${entry}/secret`,
        `${entry}/deep`,
        `${free}/.envrc`,
      ];

      const before = yield* snapshot(watched);

      const written = yield* Effect.promise(
        async () =>
          await runAll(
            {
              dir,
              filesystem: {
                allowWrite: [entry, free],
                denyWrite: [
                  ".envrc",
                  ".github/workflows",
                  "a/b/.vscode*",
                  "x/q/b/y/*",
                  `${entry}/secret`,
                  `${link}/deep/secret`,
                ],
              },
            },
            [
              "echo x > .envrc",
              "echo x > .ENVRC",
              "rm .envrc",
              "ln .envrc copy",
              'echo x > "$ENTRY/.envrc"',
              "echo x > .github/workflows/ci.yml",
              "mkdir .github/workflows/new",
              "mv .github g",
              "mv a/b/.vscode a/b/v",
              "mkdir a/b/.VSCODE-2",
              "echo x > a/b/.vscode/settings.json",
              'echo x > "$ENTRY/secret/key"',
              'mv "$ENTRY/secret" "$ENTRY/moved"',
              'mv "$ENTRY/deep" "$ENTRY/moved-deep"',
              throughTemp("a", "b/.vscode/settings.json"),
              throughTemp("x/q/b/y", "c"),
              throughTemp("$FREE", ".envrc"),
            ],
            { ENTRY: entry, FREE: free }
          )
      );

      const after = yield* snapshot(watched);

      const others =
        "echo x > envrc && echo x > .github/workflows/ci-yml && mkdir -p .github/ISSUE_TEMPLATE && mv a/b a/d && mv a/d a/b && echo x > notes.tmp && mv notes.tmp notes && rm notes envrc";

      const allowed = yield* Effect.promise(
        async () =>
          await runAll(
            {
              dir,
              filesystem: { denyWrite: [".envrc", ".github/workflows/*.yml"] },
            },
            [others]
          )
      );

      const copies = [
        "echo x > .ENVRC",
        throughTemp("a", "b/.vscode/settings.json"),
        throughTemp("x/q/b/y", "c"),
        throughTemp("$FREE", ".envrc"),
      ];

      const denied = before.filter((line) => !line.includes("/a/c"));

      expect({
        after: isLinux ? after.filter((line) => denied.includes(line)) : after,
        allowed,
        written,
      }).toStrictEqual({
        after: isLinux ? denied : before,
        allowed: [others],
        written: isLinux ? copies : [],
      });
    })
  );
});
