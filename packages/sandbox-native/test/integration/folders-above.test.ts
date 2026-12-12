import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import type { SeatbeltSandboxOptions } from "../../src/seatbelt-options.ts";
import { seatbeltSandbox } from "../../src/seatbelt.ts";
import { onHost } from "./seatbelt.test-utils.ts";

const onMacos = process.platform === "darwin";

const escapedQuote = String.raw`'\''`;

const quote = (text: string) => `'${text.replaceAll("'", escapedQuote)}'`;

const makeFolders = async (...folders: readonly string[]) => {
  await onHost(
    Effect.gen(function* makeAll() {
      const fs = yield* FileSystem.FileSystem;

      for (const folder of folders) {
        yield* fs.makeDirectory(folder, { recursive: true });
      }
    })
  );
};

const exists = async (file: string) =>
  await onHost(
    Effect.gen(function* fileExists() {
      const fs = yield* FileSystem.FileSystem;

      return yield* fs.exists(file);
    })
  );

const inSandbox = async (options: SeatbeltSandboxOptions, command: string) => {
  const box = await seatbeltSandbox(options).create({});

  try {
    return await box.process.exec(command);
  } finally {
    await box.destroy();
  }
};

describe.skipIf(!onMacos)(
  "a command that may write a folder above a protected path",
  () => {
    let root = "";

    beforeAll(async () => {
      root = await onHost(
        Effect.gen(function* makeRoot() {
          const fs = yield* FileSystem.FileSystem;

          return yield* fs.realPath(
            yield* fs.makeTempDirectory({ prefix: "seatbelt-above-" })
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

    const foldersFor = (name: string) => ({
      target: `${root}/${name}/target`,
      writable: `${root}/${name}/writable`,
    });

    it("cannot point a nested filesystem.allowWrite entry elsewhere by renaming a folder above it", async () => {
      const { target, writable } = foldersFor("nested");

      const entry = `${writable}/a/b`;

      await makeFolders(entry, target);

      const options = { filesystem: { allowWrite: [writable, entry] } };

      await inSandbox(
        options,
        [
          `cd ${quote(writable)}`,
          "mv a a.old",
          "mkdir c",
          `ln -s ${quote(target)} c/b`,
          "mv c a",
        ].join("; ")
      );

      const planted = quote(`${entry}/planted`);

      await inSandbox(options, `echo x > ${planted}`);

      await expect(exists(`${target}/planted`)).resolves.toBeFalsy();
    });

    it("cannot point dir elsewhere by renaming a folder above it inside filesystem.allowWrite", async () => {
      const { target, writable } = foldersFor("dir");

      const dir = `${writable}/a/work`;

      await makeFolders(dir, target);

      const options = { dir, filesystem: { allowWrite: [writable] } };

      await inSandbox(
        options,
        [
          `cd ${quote(writable)}`,
          "mv a a.old",
          "mkdir c",
          `ln -s ${quote(target)} c/work`,
          "ln -s c a",
        ].join("; ")
      );

      await inSandbox(options, "echo x > planted");

      await expect(exists(`${target}/planted`)).resolves.toBeFalsy();
    });

    it("cannot swap its own sandbox folder in a baseDir inside filesystem.allowWrite", async () => {
      const { target, writable } = foldersFor("base");

      const baseDir = `${writable}/boxes`;

      await makeFolders(baseDir, target);

      const options = {
        baseDir,
        filesystem: { allowWrite: [writable] },
        removeOnDestroy: false,
      };

      const box = await seatbeltSandbox(options).create({});

      const own = quote(box.id);

      try {
        await box.process.exec(
          [
            `mv ${own} ${own}.old`,
            `mkdir ${own}.new`,
            `cp ${own}.old/sandbox.json ${own}.new/`,
            `ln -s ${quote(target)} ${own}.new/workspace`,
            `mv ${own}.new ${own}`,
          ].join("; ")
        );
      } finally {
        await box.destroy();
      }

      const resumed = await seatbeltSandbox(options).resume({ id: box.id });

      try {
        await resumed?.process.exec("echo x > planted");
      } finally {
        await resumed?.destroy();
      }

      await expect(exists(`${target}/planted`)).resolves.toBeFalsy();
    });
  }
);
