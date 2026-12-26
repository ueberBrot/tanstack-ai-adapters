import { describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { identity } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as UserDirectories from "effect/persistence/UserDirectories";
import * as Result from "effect/Result";

import { startRuntime } from "../../src/sandbox/runtime.ts";
import { createSandbox } from "../../src/sandbox/sandbox.ts";
import { pinnedBaseFolder } from "../../src/workspace/baseFolder.ts";
import { outsideRemovedDir } from "../../src/workspace/baseInDir.ts";
import {
  isLinux,
  isSupported,
  native,
  nativeSandbox,
} from "../platform.test-utils.ts";
import { hostWithCommands, onHost } from "../sandbox.test-utils.ts";

const replacingNewFolderWithLinkTo =
  (target: string) => (fs: FileSystem.FileSystem) =>
    FileSystem.make({
      ...fs,
      makeTempDirectory: Effect.fnUntraced(function* makeThenReplace(options) {
        const made = yield* fs.makeTempDirectory(options);

        yield* fs.remove(made, { recursive: true });

        yield* fs.symlink(target, made);

        return made;
      }),
    });

const refused = () => Effect.succeed("refused");

describe("the baseDir without the option", () => {
  it.live(
    "is the system temp folder that the first of TMPDIR, TMP and TEMP that is set and not empty names, or /tmp, and never a link in a folder that commands could write or a folder other than the first",
    Effect.fnUntraced(function* isTheSystemTemp() {
      const { bases, root, temp } = yield* Effect.gen(
        function* baseFromEnvironment() {
          const fs = yield* FileSystem.FileSystem;

          const made = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "seatbelt-temp-" })
          );

          yield* fs.symlink(made, `${made}/link`);

          const baseWith = (env: Readonly<Record<string, string>>) =>
            pinnedBaseFolder(
              Result.getOrThrow(native.decodeOptions({}))
            )().pipe(
              Effect.catchTag("BaseFolderMoved", refused),
              Effect.provideService(
                ConfigProvider.ConfigProvider,
                ConfigProvider.fromEnv({ env: { HOME: made, ...env } })
              )
            );

          const pinned = pinnedBaseFolder(
            Result.getOrThrow(native.decodeOptions({ baseDir: `${made}/up/4` }))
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
              baseWith({ TEMP: `${made}/3`, TMP: "", TMPDIR: "" }),
              baseWith({ TEMP: "", TMP: "", TMPDIR: "" }),
              baseWith({ TMPDIR: `${made}/link/` }),
              leadTo(made).pipe(Effect.andThen(pinned)),
              leadTo(`${made}/other`).pipe(Effect.andThen(pinned)),
            ]),
            root: made,
            temp: yield* fs.realPath("/tmp"),
          };
        }
      ).pipe(
        Effect.scoped,
        Effect.provide(
          native.layer.pipe(
            Layer.provideMerge(UserDirectories.layer),
            Layer.provideMerge(hostWithCommands)
          )
        )
      );

      expect(bases).toStrictEqual([
        `${root}/1`,
        `${root}/2`,
        `${root}/3`,
        temp,
        `${root}/3`,
        temp,
        "refused",
        `${root}/4`,
        "refused",
      ]);
    })
  );
});

describe.skipIf(!isSupported)("the baseDir that create() pinned", () => {
  it.live(
    "refuses the system temp folder when TMPDIR leads through dir and out of it again, and destroy() would remove that way",
    Effect.fnUntraced(function* refusesTheSystemTemp() {
      const outcome = yield* Effect.gen(function* tempThroughDir() {
        const fs = yield* FileSystem.FileSystem;

        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "seatbelt-base-" })
        );

        yield* fs.makeDirectory(`${root}/dir`);

        yield* fs.makeDirectory(`${root}/outside`);

        yield* fs.symlink(`${root}/outside`, `${root}/dir/out`);

        const config = Result.getOrThrow(
          native.decodeOptions({ dir: `${root}/dir`, removeOnDestroy: true })
        );

        return yield* pinnedBaseFolder(config)().pipe(
          Effect.flatMap((base) => outsideRemovedDir(config, base)),
          Effect.catchTag("BaseFolderInDir", refused),
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnv({
              env: { HOME: root, TMPDIR: `${root}/dir/out/temp` },
            })
          )
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          native.layer.pipe(
            Layer.provideMerge(UserDirectories.layer),
            Layer.provideMerge(hostWithCommands)
          )
        )
      );

      expect(outcome).toBe("refused");
    })
  );

  it.live.each(["", "/", "//", "/."])(
    "refuses a baseDir that is a link in a folder that commands could write, also with %j after it",
    Effect.fnUntraced(function* refusesABasedirThat(after) {
      const root = yield* onHost(
        Effect.gen(function* linkedBase() {
          const fs = yield* FileSystem.FileSystem;

          const made = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "seatbelt-base-" })
          );

          yield* fs.makeDirectory(`${made}/target`);

          yield* fs.symlink(`${made}/target`, `${made}/base`);

          return made;
        })
      );

      yield* Effect.promise(async () => {
        await expect(
          nativeSandbox({ baseDir: `${root}/base${after}` }).create({})
        ).rejects.toThrow(/is a link in a folder that commands could write/u);
      });
    })
  );

  it.live(
    "leads later sandboxes to no other folder when a command may write the folder of a link above baseDir",
    Effect.fnUntraced(function* keepsLinkAboveBase() {
      const root = yield* onHost(
        Effect.gen(function* linkAboveBase() {
          const fs = yield* FileSystem.FileSystem;

          const made = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "seatbelt-base-" })
          );

          yield* fs.makeDirectory(`${made}/code`);

          yield* fs.makeDirectory(`${made}/data`);

          yield* fs.makeDirectory(`${made}/elsewhere`);

          yield* fs.symlink(`${made}/data`, `${made}/code/link`);

          return made;
        })
      );

      const createThenRun = (command: string) =>
        Effect.tryPromise({
          catch: String,
          try: async () => {
            const box = await nativeSandbox({
              baseDir: `${root}/code/link/boxes`,
              filesystem: { allowWrite: [`${root}/code`] },
            }).create({});

            await box.process.exec(command);

            await box.destroy();

            return "made";
          },
        }).pipe(Effect.match({ onFailure: identity, onSuccess: identity }));

      const outcomes = yield* Effect.all([
        createThenRun(
          `rm "${root}/code/link"; ln -s "${root}/elsewhere" "${root}/code/link"`
        ),
        createThenRun("true"),
      ]);

      const { elsewhere, link } = yield* onHost(
        Effect.gen(function* readFolders() {
          const fs = yield* FileSystem.FileSystem;

          return {
            elsewhere: yield* fs.readDirectory(`${root}/elsewhere`),
            link: yield* fs.readLink(`${root}/code/link`),
          };
        })
      );

      const outcome = isLinux
        ? `leads through the symbolic link "${root}/code/link", which a command could replace`
        : "made";

      expect({
        elsewhere,
        link,
        outcomes: outcomes.map((text) => text.includes(outcome)),
      }).toStrictEqual({
        elsewhere: [],
        link: `${root}/data`,
        outcomes: [true, true],
      });
    })
  );

  it.live.each([
    { base: "dir/out/boxes", dir: "dir" },
    { base: "dir/out/boxes", dir: "real" },
    { base: "hop/boxes", dir: "dir" },
    { base: "hop/boxes", dir: "real" },
  ])(
    "refuses the baseDir $base, which leads through dir and out of it again, when destroy() would remove that way (dir is $dir)",
    Effect.fnUntraced(function* refusesTheBasedirWhich({ base, dir }) {
      const root = yield* onHost(
        Effect.gen(function* baseThroughDir() {
          const fs = yield* FileSystem.FileSystem;

          const made = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "seatbelt-base-" })
          );

          yield* fs.makeDirectory(`${made}/real`);

          yield* fs.makeDirectory(`${made}/outside`);

          yield* fs.symlink(`${made}/real`, `${made}/dir`);

          yield* fs.symlink(`${made}/outside`, `${made}/real/out`);

          yield* fs.symlink(`${made}/dir/../outside`, `${made}/hop`);

          return made;
        })
      );

      yield* Effect.promise(async () => {
        await expect(
          nativeSandbox({
            baseDir: `${root}/${base}`,
            dir: `${root}/${dir}`,
            removeOnDestroy: true,
          }).create({})
        ).rejects.toThrow("choose a baseDir outside dir");
      });
    })
  );

  it.live(
    "refuses a sandbox folder that a link swapped in after the check led out of baseDir, and removes that folder",
    Effect.fnUntraced(function* refusesASandboxFolder() {
      const { linked, target } = yield* onHost(
        Effect.gen(function* linkAfterCheck() {
          const fs = yield* FileSystem.FileSystem;

          const root = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "seatbelt-base-" })
          );

          yield* fs.makeDirectory(`${root}/target`);

          yield* fs.symlink(`${root}/target`, `${root}/base`);

          return { linked: `${root}/base`, target: `${root}/target` };
        })
      );

      const { run } = startRuntime(native.layer);
      const config = Result.getOrThrow(native.decodeOptions({}));

      const outcome = yield* Effect.promise(
        async () =>
          await run(
            createSandbox(
              config,
              {
                adapter: Option.none(),
                network: false,
                workspaceRoot: "/workspace",
                writeWorkspace: true,
              },
              () => Effect.succeed(linked)
            ).pipe(
              Effect.as("made"),
              Effect.catchTag("BaseFolderMoved", refused)
            )
          )
      );

      const left = yield* onHost(
        Effect.gen(function* listTarget() {
          const fs = yield* FileSystem.FileSystem;

          return yield* fs.readDirectory(target);
        })
      );

      expect({ left, outcome }).toStrictEqual({
        left: [],
        outcome: "refused",
      });
    })
  );

  it.live.each([
    { leadsTo: "a folder outside baseDir", target: "precious" },
    {
      leadsTo: "the folder of another sandbox",
      target: "base/tanstack-sandbox-Other1",
    },
  ])(
    "refuses a new sandbox folder that a command replaced with a link to $leadsTo, and removes nothing there",
    Effect.fnUntraced(function* refusesReplacedFolder({ target }) {
      const { base, kept } = yield* onHost(
        Effect.gen(function* folderWithFile() {
          const fs = yield* FileSystem.FileSystem;

          const root = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "seatbelt-base-" })
          );

          yield* fs.makeDirectory(`${root}/${target}`, { recursive: true });

          yield* fs.makeDirectory(`${root}/base`, { recursive: true });

          yield* fs.writeFileString(`${root}/${target}/file`, "mine");

          return { base: `${root}/base`, kept: `${root}/${target}` };
        })
      );

      const { run } = startRuntime(native.layer);
      const config = Result.getOrThrow(native.decodeOptions({}));

      const outcome = yield* Effect.promise(
        async () =>
          await run(
            createSandbox(
              config,
              {
                adapter: Option.none(),
                network: false,
                workspaceRoot: "/workspace",
                writeWorkspace: true,
              },
              () => Effect.succeed(base)
            ).pipe(
              Effect.as("made"),
              Effect.catch(refused),
              Effect.updateService(
                FileSystem.FileSystem,
                replacingNewFolderWithLinkTo(kept)
              )
            )
          )
      );

      const left = yield* onHost(
        Effect.gen(function* listKept() {
          const fs = yield* FileSystem.FileSystem;

          return yield* fs
            .readDirectory(kept)
            .pipe(Effect.orElseSucceed(() => []));
        })
      );

      expect({ left, outcome }).toStrictEqual({
        left: ["file"],
        outcome: "refused",
      });
    })
  );
});
