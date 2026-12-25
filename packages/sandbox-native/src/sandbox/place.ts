import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as UserDirectories from "effect/persistence/UserDirectories";

import { fileCommandRunner, shell } from "../platform/fileCommand.ts";
import type { SandboxConfig } from "../platform/options.ts";
import { Platform } from "../platform/platform.ts";
import { networkGrantOf } from "../platform/record.ts";
import type { SandboxRecord } from "../platform/record.ts";
import { BaseFolderMoved } from "../workspace/baseFolder.ts";
import type { BaseFolder } from "../workspace/baseFolder.ts";
import { outsideRemovedDir } from "../workspace/baseInDir.ts";
import { CopyFailed, copyFolders } from "../workspace/copy.ts";
import {
  createRoot,
  folderIdentity,
  foldersOf,
  removeFolders,
} from "../workspace/folders.ts";
import type { SandboxAccess } from "../workspace/folders.ts";
import { canonicalPath, pathOnDisk } from "../workspace/links.ts";
import { isWithin, isWithinOnDisk } from "../workspace/paths.ts";
import { pathOfDir } from "../workspace/recorded.ts";

class FolderSetupFailed extends Data.TaggedError("FolderSetupFailed")<{
  readonly provider: string;
  readonly root: string;
  readonly stderr: string;
}> {
  override get message() {
    return `${this.provider}: cannot set up the folders of ${JSON.stringify(this.root)}: ${this.stderr.trim()}`;
  }
}

const runInRoot = Effect.fnUntraced(function* setUpInRoot(
  root: string,
  script: string,
  args: readonly string[]
) {
  const platform = yield* Platform;

  const run = fileCommandRunner(
    platform.fileCommand({
      folders: [root],
      pinned: [root],
      unreadable: [],
      waypoints: [],
    }),
    "/"
  );

  const { exitCode, stderr } = yield* run(shell(script, args));

  if (exitCode !== 0) {
    yield* new FolderSetupFailed({ provider: platform.name, root, stderr });
  }
});

const prepareScript = [
  'target="$1"; library="$2"; shift 2',
  'mkdir -p -- "$@" || exit 1',
  'mkdir -p -- "$library"',
  'link="$library/Keychains"',
  'if [ -n "$target" ] && [ ! -e "$link" ] && [ ! -L "$link" ]; then ln -s -- "$target" "$link"; fi',
  "exit 0",
].join("\n");

const prepareFolders = Effect.fnUntraced(function* prepare(
  { home, root, temp, workspace }: Effect.Success<ReturnType<typeof foldersOf>>,
  keychain: boolean,
  isNew: boolean
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directories = yield* UserDirectories.UserDirectories;

  const inRoot = isWithin(path, root, workspace);

  const keychains = keychain
    ? path.join(yield* directories.home, "Library", "Keychains")
    : "";

  yield* runInRoot(root, prepareScript, [
    keychains,
    path.join(home, "Library"),
    temp,
    ...(inRoot && isNew ? [workspace] : []),
  ]);

  if (!inRoot && isNew) {
    yield* fs.makeDirectory(yield* canonicalPath(workspace), {
      recursive: true,
    });
  }

  return {
    home,
    temp,
    workspace: inRoot ? workspace : yield* pathOnDisk(workspace),
  };
});

export type Place =
  | {
      readonly _tag: "Copy";
      readonly access: SandboxAccess;
      readonly base: BaseFolder;
      readonly from: SandboxRecord;
      readonly mount: Exclude<SandboxRecord["mount"], "Direct" | "Snapshot">;
    }
  | {
      readonly _tag: "Existing";
      readonly record: SandboxRecord;
    }
  | {
      readonly _tag: "New";
      readonly access: SandboxAccess;
      readonly base: BaseFolder;
    };

export const Places = Data.taggedEnum<Place>();

const rollBack = (root: string, exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit)
    ? removeFolders([root]).pipe(
        Effect.andThen(Platform.use(({ record }) => record.remove(root))),
        Effect.ignore
      )
    : Effect.void;

const newRoot = Effect.fnUntraced(function* createRootInBase(
  config: SandboxConfig,
  base: BaseFolder
) {
  const path = yield* Path.Path;
  const pinned = yield* outsideRemovedDir(config, yield* base());

  const root = yield* Effect.acquireRelease(createRoot(pinned), rollBack);

  if (path.dirname(root) !== pinned) {
    return yield* new BaseFolderMoved({
      base: pinned,
      provider: (yield* Platform).name,
    });
  }

  return root;
});

const identityOf = (folder: string) =>
  Effect.flatMap(folderIdentity(folder), Effect.fromOption);

const writeRecord = Effect.fnUntraced(function* recordPlaced(
  config: SandboxConfig,
  { adapter, network, workspaceRoot, writeWorkspace }: SandboxAccess,
  placed: Pick<
    SandboxRecord,
    "dir" | "mount" | "removeOnDestroy" | "root" | "sourceDir" | "workspace"
  >
) {
  const record = {
    ...placed,
    networkGrant: network ? networkGrantOf(config) : undefined,
    rootFolder: yield* identityOf(placed.root),
    workspaceFolder: yield* identityOf(placed.workspace),
    adapter,
    network,
    workspaceRoot,
    writeWorkspace,
  } satisfies SandboxRecord;

  yield* (yield* Platform).record.write(record);

  return record;
});

const removedOnDestroy = (
  { removeOnDestroy }: SandboxConfig,
  mount: SandboxRecord["mount"]
) => mount === "Fork" || (mount !== "Snapshot" && removeOnDestroy);

export const placeCopy = Effect.fnUntraced(function* copyIntoNewRoot(
  config: SandboxConfig,
  access: SandboxAccess,
  base: BaseFolder,
  from: SandboxRecord,
  mount: Exclude<SandboxRecord["mount"], "Direct">
) {
  const path = yield* Path.Path;
  const platform = yield* Platform;
  const root = yield* newRoot(config, base);

  if (isWithinOnDisk(platform, path, from.workspace, root)) {
    return yield* new CopyFailed({
      from: from.workspace,
      provider: platform.name,
      reason: `the copy would lie in it, at ${JSON.stringify(root)}: choose a baseDir outside dir`,
    });
  }

  const source = yield* foldersOf(from.root, Option.some(from.workspace));
  const { home, temp, workspace } = yield* foldersOf(root, Option.none());

  yield* runInRoot(root, 'mkdir -- "$@"', [
    home,
    workspace,
    ...(mount === "Snapshot" ? [] : [temp]),
  ]);

  const record = yield* writeRecord(config, access, {
    dir: Option.none(),
    removeOnDestroy: removedOnDestroy(config, mount),
    sourceDir:
      from.mount === "Direct" ? Option.some(from.workspace) : from.sourceDir,
    mount,
    root,
    workspace,
  });

  yield* copyFolders(config, root, [
    { from: source.home, to: home },
    { from: source.workspace, to: workspace },
  ]);

  return record;
});

const placeNew = Effect.fnUntraced(function* placeInNewRoot(
  config: SandboxConfig,
  access: SandboxAccess,
  base: BaseFolder
) {
  const root = yield* newRoot(config, base);

  const prepared = yield* prepareFolders(
    yield* foldersOf(root, config.dir),
    config.keychain,
    true
  );

  const record = yield* writeRecord(config, access, {
    root,
    dir: yield* pathOfDir(config),
    mount: Option.isSome(config.dir) ? "Direct" : "Clone",
    removeOnDestroy: config.removeOnDestroy,
    sourceDir: Option.none(),
    workspace: prepared.workspace,
  });

  return { ...prepared, record, root };
});

export const placeFolders = Effect.fnUntraced(function* placeSandbox(
  config: SandboxConfig,
  place: Place
) {
  if (Places.$is("New")(place)) {
    return yield* placeNew(config, place.access, place.base);
  }

  const record = Places.$is("Copy")(place)
    ? yield* placeCopy(
        config,
        place.access,
        place.base,
        place.from,
        place.mount
      )
    : place.record;

  const { root } = record;

  const prepared = yield* prepareFolders(
    yield* foldersOf(root, Option.some(record.workspace)),
    config.keychain,
    false
  );

  return { ...prepared, record, root };
});
