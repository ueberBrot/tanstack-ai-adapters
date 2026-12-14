import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { seatbeltProfile } from "../../src/profile.ts";
import { fileCommandRunner, shell } from "../../src/sandbox/file-command.ts";
import type { SeatbeltSandboxOptions } from "../../src/seatbelt-options.ts";
import { seatbeltSandbox } from "../../src/seatbelt.ts";
import { hostWithCommands, inSequence, onHost } from "./seatbelt.test-utils.ts";

const onMacos = process.platform === "darwin";

const writeHost = async (files: Readonly<Record<string, string>>) => {
  await onHost(
    Effect.gen(function* write() {
      const fs = yield* FileSystem.FileSystem;

      for (const [file, text] of Object.entries(files)) {
        yield* fs.makeDirectory(file.slice(0, file.lastIndexOf("/")), {
          recursive: true,
        });

        yield* fs.writeFileString(file, text);
      }
    })
  );
};

const filesIn = (fs: FileSystem.FileSystem, path: string) =>
  fs.readDirectory(path, { recursive: true }).pipe(
    Effect.map((names) => names.toSorted().map((name) => `${path}/${name}`)),
    Effect.orElseSucceed(() => [path])
  );

const snapshot = async (paths: readonly string[]) =>
  await onHost(
    Effect.gen(function* read() {
      const fs = yield* FileSystem.FileSystem;

      const files = yield* Effect.all(paths.map((path) => filesIn(fs, path)));

      return yield* Effect.all(
        files.flat().map((file) =>
          fs.readFileString(file).pipe(
            Effect.map((text) => `${file}=${text}`),
            Effect.orElseSucceed(() => file)
          )
        )
      );
    })
  );

const runAll = async (
  options: SeatbeltSandboxOptions,
  commands: readonly string[],
  env: Readonly<Record<string, string>> = {}
) => {
  const box = await seatbeltSandbox(options).create({});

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

const Name = Schema.Literals(["a", "B", ".envrc", "x1", "xy"]);

const PatternPart = Schema.Literals([
  "a",
  "b",
  ".ENVRC",
  "*",
  "?1",
  "x*",
  "**",
]);

const WriteCase = Schema.Tuple([
  Schema.Array(PatternPart).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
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
    name !== "" &&
    (head === "?" || head === name.charAt(0)) &&
    nameMatches(tail, name.slice(1))
  );
};

const pathMatches = (
  pattern: readonly string[],
  names: readonly string[]
): boolean => {
  const [head, ...rest] = pattern;

  if (head === undefined) {
    return names.length === 0;
  }

  if (head === "**") {
    const least = rest.length === 0 ? 1 : 0;

    return [...Array.from({ length: names.length + 1 }).keys()].some(
      (skip) => skip >= least && pathMatches(rest, names.slice(skip))
    );
  }

  const [name, ...below] = names;

  return (
    name !== undefined &&
    nameMatches(head.toLowerCase(), name.toLowerCase()) &&
    pathMatches(rest, below)
  );
};

const isDenied = (pattern: readonly string[], names: readonly string[]) =>
  names.some((_name, index) => pathMatches(pattern, names.slice(0, index + 1)));

const writesUnderPattern = ([pattern, names]: typeof WriteCase.Type) =>
  Effect.scoped(
    Effect.gen(function* writeCase() {
      const fs = yield* FileSystem.FileSystem;

      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "seatbelt-deny-" })
      );

      const profile = seatbeltProfile({
        allowWrite: [],
        keychain: false,
        linkFree: [],
        network: { _tag: "Offline" },
        pinned: [],
        unreadable: [],
        writable: [root],
        writeDenied: {
          except: [],
          paths: [],
          patterns: [pattern.join("/")],
          roots: [root],
        },
      });

      const path = [root, ...names].join("/");

      const { exitCode } = yield* fileCommandRunner(
        profile,
        "/"
      )(
        shell('mkdir -p -- "$2" && echo x > "$1"', [
          path,
          [root, ...names.slice(0, -1)].join("/"),
        ])
      );

      return (exitCode === 0) === !isDenied(pattern, names);
    })
  );

describe.skipIf(!onMacos)("filesystem.denyWrite", () => {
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
    "denies a write exactly where a filesystem.denyWrite pattern matches the path or a folder above it, in any case",
    [
      Schema.Array(WriteCase).check(
        Schema.isMinLength(casesPerRun),
        Schema.isMaxLength(casesPerRun)
      ),
    ],
    ([cases]) =>
      Effect.all(cases.map(writesUnderPattern), {
        concurrency: casesPerRun,
      }).pipe(
        Effect.map((held) => held.every(Boolean)),
        Effect.provide(hostWithCommands)
      ),
    { arbitrary: { runs: 5 } }
  );

  it("denies filesystem.denyWrite in dir and filesystem.allowWrite, also through a case variant, a rename of a folder above it or a hard link", async () => {
    const dir = `${root}/deny/dir`;
    const entry = `${root}/deny/entry`;

    await writeHost({
      [`${dir}/.envrc`]: "keep",
      [`${dir}/.github/workflows/ci.yml`]: "keep",
      [`${dir}/a/b/.vscode/settings.json`]: "keep",
      [`${entry}/.envrc`]: "keep",
      [`${entry}/secret/key`]: "keep",
      [`${entry}/deep/secret/key`]: "keep",
    });

    const watched = [
      `${dir}/.envrc`,
      `${dir}/.github`,
      `${dir}/a`,
      `${entry}/.envrc`,
      `${entry}/secret`,
      `${entry}/deep`,
    ];

    const before = await snapshot(watched);

    const written = await runAll(
      {
        dir,
        filesystem: {
          allowWrite: [entry],
          denyWrite: [
            ".envrc",
            ".github/workflows",
            "**/.vscode",
            `${entry}/secret`,
            `${entry}/deep/secret`,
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
        "mkdir -p c/.VSCode",
        "echo x > a/b/.vscode/settings.json",
        'echo x > "$ENTRY/secret/key"',
        'mv "$ENTRY/secret" "$ENTRY/moved"',
        'mv "$ENTRY/deep" "$ENTRY/moved-deep"',
      ],
      { ENTRY: entry }
    );

    const after = await snapshot(watched);

    const others =
      "echo x > envrc && mkdir -p .github/ISSUE_TEMPLATE && mv a/b a/c && mv a/c a/b";

    const allowed = await runAll(
      { dir, filesystem: { denyWrite: [".envrc", ".github/workflows"] } },
      [others]
    );

    expect({ after, allowed, written }).toStrictEqual({
      after: before,
      allowed: [others],
      written: [],
    });
  });
});
