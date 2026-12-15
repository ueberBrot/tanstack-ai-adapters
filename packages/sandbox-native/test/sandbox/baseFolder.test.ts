import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as NodePath from "@effect/platform-node-shared/NodePath";
import { describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as UserDirectories from "effect/persistence/UserDirectories";
import * as Result from "effect/Result";

import { SharedProxy } from "../../src/net/sharedProxy.ts";
import { pinnedBaseFolder } from "../../src/sandbox/baseFolder.ts";
import { decodeOptions } from "../../src/sandbox/options.ts";
import { startRuntime } from "../../src/sandbox/runtime.ts";
import { makeSandbox } from "../../src/sandbox/sandbox.ts";
import { onHost } from "../seatbelt.test-utils.ts";

const onMacos = process.platform === "darwin";

const refused = () => Effect.succeed("refused");

describe("the baseDir without the option", () => {
  it("is the system temp folder that TMPDIR, TMP or TEMP names, or /tmp, and never a link in a folder that commands could write or a folder other than the first", async () => {
    const { bases, root, temp } = await Effect.runPromise(
      Effect.gen(function* baseFromEnvironment() {
        const fs = yield* FileSystem.FileSystem;

        const made = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "seatbelt-temp-" })
        );

        yield* fs.symlink(made, `${made}/link`);

        const baseWith = (env: Readonly<Record<string, string>>) =>
          pinnedBaseFolder(Result.getOrThrow(decodeOptions({})))().pipe(
            Effect.catchTag("BaseFolderMoved", refused),
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromEnv({ env: { HOME: made, ...env } })
            )
          );

        const pinned = pinnedBaseFolder(
          Result.getOrThrow(decodeOptions({ baseDir: `${made}/up/4` }))
        )().pipe(Effect.catchTag("BaseFolderMoved", refused));

        const leadTo = (folder: string) =>
          fs
            .remove(`${made}/up`, { force: true })
            .pipe(Effect.andThen(fs.symlink(folder, `${made}/up`)));

        yield* fs.makeDirectory(`${made}/other`);

        return {
          bases: yield* Effect.all([
            baseWith({
              TEMP: `${made}/3`,
              TMP: `${made}/2`,
              TMPDIR: `${made}/1/`,
            }),
            baseWith({ TEMP: `${made}/3`, TMP: `${made}/2` }),
            baseWith({ TEMP: `${made}/3` }),
            baseWith({}),
            baseWith({ TMPDIR: `${made}/link/` }),
            leadTo(made).pipe(Effect.andThen(pinned)),
            leadTo(`${made}/other`).pipe(Effect.andThen(pinned)),
          ]),
          root: made,
          temp: yield* fs.realPath("/tmp"),
        };
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeFileSystem.layer,
            NodePath.layer,
            UserDirectories.layer
          )
        )
      )
    );

    expect(bases).toStrictEqual([
      `${root}/1`,
      `${root}/2`,
      `${root}/3`,
      temp,
      "refused",
      `${root}/4`,
      "refused",
    ]);
  });
});

describe.skipIf(!onMacos)("the baseDir that create() pinned", () => {
  it("refuses a sandbox folder that a link swapped in after the check led out of baseDir, and removes that folder", async () => {
    const { linked, target } = await onHost(
      Effect.gen(function* linkAfterCheck() {
        const fs = yield* FileSystem.FileSystem;

        const root = yield* fs.realPath(
          yield* fs.makeTempDirectory({ prefix: "seatbelt-base-" })
        );

        yield* fs.makeDirectory(`${root}/target`);

        yield* fs.symlink(`${root}/target`, `${root}/base`);

        return { linked: `${root}/base`, target: `${root}/target` };
      })
    );

    const { run } = startRuntime();
    const config = Result.getOrThrow(decodeOptions({}));

    const outcome = await run(
      Effect.gen(function* makeInLinkedBase() {
        const proxy = yield* SharedProxy;

        return yield* makeSandbox(config, proxy, {
          _tag: "New",
          access: {
            network: false,
            workspaceRoot: "/workspace",
            writeWorkspace: true,
          },
          base: () => Effect.succeed(linked),
        });
      }).pipe(Effect.as("made"), Effect.catchTag("BaseFolderMoved", refused))
    );

    const left = await onHost(
      Effect.gen(function* listTarget() {
        const fs = yield* FileSystem.FileSystem;

        return yield* fs.readDirectory(target);
      })
    );

    expect({ left, outcome }).toStrictEqual({
      left: [],
      outcome: "refused",
    });
  });
});
