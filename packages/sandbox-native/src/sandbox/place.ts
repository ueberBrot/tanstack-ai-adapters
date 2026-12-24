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
import {
  createRoot,
  folderIdentity,
  foldersOf,
  removeFolders,
} from "../workspace/folders.ts";
import type { SandboxAccess } from "../workspace/folders.ts";
import { canonicalPath, pathOnDisk } from "../workspace/links.ts";
import { isWithin } from "../workspace/paths.ts";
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

const prepareScript = [
  'target="$1"; link="$2"; shift 2',
  'mkdir -p -- "$@" || exit 1',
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
  const platform = yield* Platform;

  const library = path.join(home, "Library");
  const inRoot = isWithin(path, root, workspace);

  const keychains = keychain
    ? path.join(yield* directories.home, "Library", "Keychains")
    : "";

  const prepareInRoot = fileCommandRunner(
    platform.fileCommand({
      folders: [root],
      pinned: [root],
      unreadable: [],
      waypoints: [],
    }),
    "/"
  );

  const prepared = yield* prepareInRoot(
    shell(prepareScript, [
      keychains,
      path.join(library, "Keychains"),
      temp,
      library,
      ...(inRoot && isNew ? [workspace] : []),
    ])
  );

  if (prepared.exitCode !== 0) {
    return yield* Effect.fail(
      new FolderSetupFailed({
        provider: platform.name,
        stderr: prepared.stderr,
        root,
      })
    );
  }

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
      readonly _tag: "New";
      readonly access: SandboxAccess;
      readonly base: BaseFolder;
    }
  | {
      readonly _tag: "Existing";
      readonly record: SandboxRecord;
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

export const placeFolders = Effect.fnUntraced(function* placeSandbox(
  config: SandboxConfig,
  access: SandboxAccess,
  place: Place
) {
  if (Places.$is("Existing")(place)) {
    const { record } = place;

    const prepared = yield* prepareFolders(
      yield* foldersOf(record.root, Option.some(record.workspace)),
      config.keychain,
      false
    );

    return { ...prepared, record, root: record.root };
  }

  const root = yield* newRoot(config, place.base);

  const prepared = yield* prepareFolders(
    yield* foldersOf(root, config.dir),
    config.keychain,
    true
  );

  const record = {
    ...access,
    dir: yield* pathOfDir(config),
    mount: Option.isSome(config.dir) ? "Direct" : "Clone",
    networkGrant: access.network ? networkGrantOf(config) : undefined,
    removeOnDestroy: config.removeOnDestroy,
    root,
    rootFolder: yield* identityOf(root),
    workspace: prepared.workspace,
    workspaceFolder: yield* identityOf(prepared.workspace),
  } satisfies SandboxRecord;

  yield* (yield* Platform).record.write(record);

  return { ...prepared, record, root };
});
