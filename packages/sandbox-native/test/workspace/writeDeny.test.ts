import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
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
import { hostWithPlatform, inSequence, onHost } from "../sandbox.test-utils.ts";

const mayFail = (step: string) => `${step} 2>/dev/null`;

const writeHost = async (files: Readonly<Record<string, string>>) => {
  await onHost(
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
};

const filesIn = (fs: FileSystem.FileSystem, path: string) =>
  fs.readDirectory(path, { recursive: true }).pipe(
    Effect.map((names) =>
      Arr.sort(names, Order.String).map((name) => `${path}/${name}`)
    ),
    Effect.orElseSucceed(() => [path])
  );

const snapshot = async (paths: readonly string[]) =>
  await onHost(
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

  beforeAll(async () => {
    root = await onHost(
      Effect.gen(function* makeRoot() {
        const fs = yield* FileSystem.FileSystem;

        return yield* fs.realPath(
          yield* fs.makeTempDirectory({ prefix: "seatbelt-deny-" })
        );
      })
    );
  });

  afterAll(async () => {
    await onHost(
      Effect.gen(function* removeRoot() {
        const fs = yield* FileSystem.FileSystem;

        yield* fs.remove(root, { force: true, recursive: true });
      })
    );
  });

  it.effect.prop(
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

  it.each([
    ["writable", {}],
    ["read-only", { policy: { capabilities: { fileWrite: "deny" as const } } }],
  ])(
    "denies filesystem.denyWrite in a %s dir to sandbox.fs, also through a rename or a removal of a folder above it",
    async (name, input) => {
      const dir = `${root}/fs-${name}/dir`;

      await writeHost({
        [`${dir}/.envrc`]: "keep",
        [`${dir}/.husky/pre-commit`]: "keep",
        [`${dir}/.github/workflows/ci.yml`]: "keep",
      });

      const watched = [`${dir}/.envrc`, `${dir}/.husky`, `${dir}/.github`];

      const before = await snapshot(watched);

      const box = await nativeSandbox({
        dir,
        baseDir: `${root}/fs-${name}/boxes`,
        filesystem: { denyWrite: [".envrc", ".husky", ".github/workflows"] },
      }).create(input);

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

      try {
        const settled = await inSequence(
          calls.length,
          async (index) => await Promise.allSettled([calls[index]?.()])
        );

        expect({
          after: await snapshot(watched),
          done: settled.flat().filter(({ status }) => status === "fulfilled"),
        }).toStrictEqual({ after: before, done: [] });
      } finally {
        await box.destroy();
      }
    }
  );

  it("shows sandbox.fs a filesystem.denyWrite path only when it exists, refuses to make a missing one, and takes an existing one as made", async () => {
    const dir = `${root}/missing/dir`;

    await writeHost({
      [`${dir}/.husky/pre-commit`]: "keep",
      [`${dir}/file`]: "text",
    });

    await onHost(
      FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeDirectory(`${dir}/.vscode`))
      )
    );

    const box = await nativeSandbox({
      dir,
      filesystem: { denyWrite: [".envrc", ".github", ".husky", ".vscode"] },
    }).create({});

    const settle = async (paths: readonly string[]) =>
      await inSequence(paths.length, async (index) => {
        const [made] = await Promise.allSettled([
          box.fs.mkdir(paths[index] ?? ""),
        ]);

        return made.status;
      });

    try {
      const listed = await box.fs.list(".");

      await expect(box.fs.lstat?.(".envrc")).resolves.toBeUndefined();

      expect({
        exists: [
          await box.fs.exists(".envrc"),
          await box.fs.exists(".github"),
          await box.fs.exists(".vscode"),
        ],
        listed: Arr.sort(
          listed.map(({ name }) => name),
          Order.String
        ),
        made: await settle([".github", ".github/workflows", ".husky/_"]),
        read: await box.fs.read("file"),
        there: await settle([".husky", ".vscode", "new/deep", "new"]),
      }).toStrictEqual({
        exists: [false, false, true],
        listed: [".husky", ".vscode", "file"],
        made: ["rejected", "rejected", "rejected"],
        read: "text",
        there: ["fulfilled", "fulfilled", "fulfilled", "fulfilled"],
      });

      await expect(snapshot([dir])).resolves.toStrictEqual([
        `${dir}/.husky`,
        `${dir}/.husky/pre-commit=keep`,
        `${dir}/.vscode`,
        `${dir}/file=text`,
        `${dir}/new`,
        `${dir}/new/deep`,
      ]);
    } finally {
      await box.destroy();
    }
  });

  it.each([
    { name: "a relative entry", rule: ".sandboxes" },
    { name: "a relative * entry", rule: ".sandboxes/*" },
  ])(
    "keeps the home and temp folder writable when $name of filesystem.denyWrite covers the folder of the sandboxes",
    async ({ rule }) => {
      const dir = `${root}/covered-${uuidV4Unsafe()}`;

      await writeHost({ [`${dir}/.sandboxes/other/file`]: "keep" });

      const box = await nativeSandbox({
        baseDir: `${dir}/.sandboxes`,
        filesystem: { denyWrite: [rule] },
        dir,
      }).create({});

      try {
        const { stdout } = await box.process.exec(
          `${mayFail('for at in "$HOME" "$TMPDIR" .sandboxes/other; do echo x > "$at/file" && echo written; done')}; cat .sandboxes/other/file`
        );

        expect(stdout).toBe("written\nwritten\nkeep");

        await box.fs.write(`${box.id}/home/note`, "from fs");

        await expect(box.fs.read(`${box.id}/home/note`)).resolves.toBe(
          "from fs"
        );
      } finally {
        await box.destroy();
      }
    }
  );

  it("denies filesystem.denyWrite in dir and filesystem.allowWrite, also through a case variant, a rename of a folder above it, a move of a folder above it or of the entry through the temp folder, or a hard link, where Linux tells case apart and changes a copy in the temp folder", async () => {
    const dir = `${root}/deny/dir`;
    const entry = `${root}/deny/entry`;
    const free = `${root}/deny/free`;
    const link = `${root}/deny/link`;

    await writeHost({
      [`${dir}/.envrc`]: "keep",
      [`${dir}/.github/workflows/ci.yml`]: "keep",
      [`${dir}/a/b/.vscode/settings.json`]: "keep",
      [`${dir}/a/c/keep`]: "keep",
      [`${dir}/x/q/b/y/c`]: "keep",
      [`${entry}/.envrc`]: "keep",
      [`${entry}/secret/key`]: "keep",
      [`${entry}/deep/secret/key`]: "keep",
      [`${free}/.envrc`]: "keep",
    });

    await onHost(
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

    const before = await snapshot(watched);

    const written = await runAll(
      {
        dir,
        filesystem: {
          allowWrite: [entry, free],
          denyWrite: [
            ".envrc",
            ".github/workflows",
            "a/b/.vs*",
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
    );

    const after = await snapshot(watched);

    const others =
      "echo x > envrc && mkdir -p .github/ISSUE_TEMPLATE && mv a/b a/d && mv a/d a/b && echo x > notes.tmp && mv notes.tmp notes && rm notes envrc";

    const allowed = await runAll(
      {
        dir,
        filesystem: { denyWrite: [".envrc", ".github/workflows/*.yml"] },
      },
      [others]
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
  });
});
