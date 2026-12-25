import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { isLinux, isSupported, nativeSandbox } from "../platform.test-utils.ts";
import {
  destroyWhenScopeCloses,
  hostWithPlatform,
} from "../sandbox.test-utils.ts";

const projectWith = Effect.fnUntraced(function* projectWith(
  files: readonly string[],
  links: Readonly<Record<string, string>>
) {
  const fs = yield* FileSystem.FileSystem;

  const dir = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "deny-links-" })
  );

  for (const file of files) {
    const path = `${dir}/${file}`;

    yield* fs.makeDirectory(path.slice(0, path.lastIndexOf("/")), {
      recursive: true,
    });

    yield* fs.writeFileString(path, "keep");
  }

  for (const [link, target] of Object.entries(links)) {
    yield* fs.symlink(target, `${dir}/${link}`);
  }

  return dir;
});

const writeEach = Effect.fnUntraced(function* writeEach(
  dir: string,
  entry: string,
  files: readonly string[]
) {
  const box = yield* destroyWhenScopeCloses(
    async () =>
      await nativeSandbox({
        dir,
        filesystem: { denyWrite: [entry] },
      }).create({})
  );

  const byCommand = yield* Effect.promise(
    async () =>
      await box.process.exec(
        files
          .map((file) => `(echo command > '${file}') && echo '${file}'`)
          .join("; ")
      )
  );

  const byCall = yield* Effect.promise(
    async () =>
      await Promise.allSettled(
        files.map(async (file) => {
          await box.fs.write(file, "call");
        })
      )
  );

  return {
    byCall: files.filter(
      (_file, index) => byCall[index]?.status === "fulfilled"
    ),
    byCommand: byCommand.stdout.split("\n").filter((line) => line !== ""),
  };
});

describe.skipIf(!isSupported || isLinux)(
  "a relative filesystem.denyWrite entry through a link",
  () => {
    it.live.each([
      {
        entry: ".husky",
        free: "tools/free",
        kept: "tools/husky/pre-commit",
        links: { ".husky": "tools/husky" },
        name: "to a folder",
        through: ".husky/pre-commit",
      },
      {
        entry: ".envrc",
        free: "tools/free",
        kept: "tools/envrc",
        links: { ".envrc": "tools/envrc" },
        name: "to a file",
        through: ".envrc",
      },
      {
        entry: ".github/workflows",
        free: "ci/free",
        kept: "ci/workflows/ci.yml",
        links: { ".github": "ci" },
        name: "above it",
        through: ".github/workflows/ci.yml",
      },
      {
        entry: ".github/workflows/*.yml",
        free: "ci/free",
        kept: "ci/workflows/ci.yml",
        links: { ".github": "ci" },
        name: "above a name with *",
        through: ".github/workflows/ci.yml",
      },
    ])(
      "protects what a link $name leads to, from commands and sandbox.fs",
      ({ entry, free, kept, links, through }) =>
        Effect.gen(function* protects() {
          const dir = yield* projectWith([kept, free], links);

          expect(
            yield* writeEach(dir, entry, [through, kept, free])
          ).toStrictEqual({ byCall: [free], byCommand: [free] });
        }).pipe(Effect.provide(hostWithPlatform))
    );

    it.live.each([
      { change: "ln -s .github .github", name: "a link to itself" },
      { change: "echo x > .github", name: "a file" },
    ])(
      "lets create() work when $name stands where a folder above the entry was missing",
      ({ change }) =>
        Effect.gen(function* works() {
          const dir = yield* projectWith(["file"], {});

          const options = {
            dir,
            filesystem: {
              denyWrite: [".github/workflows", ".github/workflows/*.yml"],
            },
          };

          const first = yield* destroyWhenScopeCloses(
            async () => await nativeSandbox(options).create({})
          );

          yield* Effect.promise(async () => await first.process.exec(change));

          const second = yield* destroyWhenScopeCloses(
            async () => await nativeSandbox(options).create({})
          );

          const { stdout } = yield* Effect.promise(
            async () => await second.process.exec("echo ran")
          );

          expect(stdout).toBe("ran\n");
        }).pipe(Effect.provide(hostWithPlatform))
    );
  }
);

describe.skipIf(!isSupported)("a filesystem.denyWrite entry with *", () => {
  it.live(
    "protects the file that a matching link leads to, from commands and sandbox.fs",
    () =>
      Effect.gen(function* protectsTheTarget() {
        const dir = yield* projectWith(
          ["tools/a.sh", "tools/b.sh", "hooks/c"],
          {
            "hooks/a.sh": "../tools/a.sh",
            "hooks/b": "../tools/b.sh",
          }
        );

        expect(
          yield* writeEach(dir, "hooks/*.sh", [
            "hooks/a.sh",
            "tools/a.sh",
            "tools/b.sh",
          ])
        ).toStrictEqual({ byCall: ["tools/b.sh"], byCommand: ["tools/b.sh"] });
      }).pipe(Effect.provide(hostWithPlatform))
  );
});

describe.skipIf(!isSupported || isLinux)(
  "filesystem.denyWrite on macOS",
  () => {
    it.live.each([
      { entry: ".husky", name: "a long s", other: ".hu\u{17F}ky" },
      { entry: ".husky", name: "a Kelvin sign", other: ".hus\u{212A}y" },
      {
        entry: ".gith\u{FC}b",
        name: "a split accent",
        other: ".githu\u{308}b",
      },
      {
        entry: ".githu\u{308}b",
        name: "a joined accent",
        other: ".gith\u{FC}b",
      },
    ])(
      "covers the same name spelled with $name, which the disk does not tell apart",
      ({ entry, other }) =>
        Effect.gen(function* coversSpellings() {
          const dir = yield* projectWith(["file"], {});

          expect(yield* writeEach(dir, entry, [other, "file"])).toStrictEqual({
            byCall: ["file"],
            byCommand: ["file"],
          });
        }).pipe(Effect.provide(hostWithPlatform))
    );
  }
);
