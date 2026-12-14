import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import type { SeatbeltConfig } from "../options.ts";
import { fileProfile } from "../profile.ts";
import {
  sandboxFolderNameLength,
  sandboxFolderPrefix,
} from "../sandbox-folder-name.ts";
import { fileCommandRunner } from "./file-command.ts";
import { readRecord, writeRecord } from "./record.ts";
import { isWithin, withCanonicalParent } from "./workspace.ts";

export interface SandboxAccess {
  readonly network: boolean;
  readonly writeWorkspace: boolean;
  readonly workspaceRoot: string;
}

const ownName = new RegExp(
  `^${sandboxFolderPrefix}[\\dA-Za-z]{${sandboxFolderNameLength}}$`,
  "u"
);

const systemTemp = Config.String("TMPDIR").pipe(
  Config.orElse(() => Config.String("TMP")),
  Config.orElse(() => Config.String("TEMP")),
  Config.withDefault("/tmp"),
  Config.map((folder) =>
    folder.length > 1 && folder.endsWith("/") ? folder.slice(0, -1) : folder
  )
);

const baseFolder = (config: SeatbeltConfig) =>
  Effect.gen(function* base() {
    return Option.isSome(config.baseDir)
      ? config.baseDir.value
      : yield* systemTemp;
  });

export const foldersOf = (config: SeatbeltConfig, root: string) =>
  Effect.gen(function* folders() {
    const path = yield* Path.Path;

    return {
      home: path.join(root, "home"),
      temp: path.join(root, "tmp"),
      workspace: Option.getOrElse(config.dir, () =>
        path.join(root, "workspace")
      ),
      root,
    };
  });

export const leftoversOf = (
  { dir, removeOnDestroy }: SeatbeltConfig,
  { home, root, temp, workspace }: Effect.Success<ReturnType<typeof foldersOf>>
) => {
  if (Option.isNone(dir)) {
    return removeOnDestroy ? [root] : [temp, home];
  }

  return removeOnDestroy ? [root, workspace] : [root];
};

export const makeRoot = (config: SeatbeltConfig, access: SandboxAccess) =>
  Effect.gen(function* makeRootFolder() {
    const fs = yield* FileSystem.FileSystem;
    const base = yield* baseFolder(config);

    yield* fs.makeDirectory(base, { recursive: true });

    const root = yield* fs.realPath(
      yield* fs.makeTempDirectory({
        directory: base,
        prefix: sandboxFolderPrefix,
      })
    );

    yield* writeRecord(root, access);

    return root;
  });

const ownedRoot = (config: SeatbeltConfig, id: string) =>
  Effect.gen(function* findOwnedRoot() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const base = yield* fs
      .realPath(yield* baseFolder(config))
      .pipe(Effect.option);

    const named =
      Option.isSome(base) &&
      path.isAbsolute(id) &&
      path.dirname(id) === base.value &&
      ownName.test(path.basename(id));

    if (!named) {
      return false;
    }

    const info = yield* fs.lstat(id).pipe(Effect.option);

    return Option.isSome(info) && info.value.type === "Directory";
  });

const typeIfThere = (path: string) =>
  Effect.gen(function* typeOf() {
    const fs = yield* FileSystem.FileSystem;

    return yield* fs.lstat(path).pipe(
      Effect.map((info) => Option.some(info.type)),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(Option.none<FileSystem.File.Type>())
      )
    );
  });

const isIntact = (config: SeatbeltConfig, root: string) =>
  Effect.gen(function* intact() {
    const path = yield* Path.Path;
    const { home, temp, workspace } = yield* foldersOf(config, root);

    const folders = [home, temp, workspace].filter((folder) =>
      isWithin(path, root, folder)
    );

    const types = yield* Effect.all(folders.map(typeIfThere));

    const appleDouble = yield* typeIfThere(
      path.join(path.dirname(root), `._${path.basename(root)}`)
    );

    return (
      Option.isNone(appleDouble) &&
      types.every(
        (type) => Option.getOrElse(type, () => "Directory") === "Directory"
      )
    );
  });

export const existingRoot = (config: SeatbeltConfig, id: string) =>
  Effect.gen(function* findExistingRoot() {
    if (!(yield* ownedRoot(config, id)) || !(yield* isIntact(config, id))) {
      return Option.none<SandboxAccess>();
    }

    return yield* readRecord(id);
  });

export const removeFolders = (folders: readonly string[]) =>
  Effect.gen(function* remove() {
    const own = yield* Effect.all(folders.map(withCanonicalParent));

    const removeOwn = fileCommandRunner(
      fileProfile({ folders: own, linkFree: [], pinned: [], unreadable: [] }),
      "/"
    );

    yield* removeOwn(["/bin/rm", "-rf", "--", ...own]);
  }).pipe(Effect.ignore);
