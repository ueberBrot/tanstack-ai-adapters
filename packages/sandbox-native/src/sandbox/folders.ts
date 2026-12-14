import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import type { SeatbeltConfig } from "../options.ts";
import { fileProfile } from "../profile.ts";
import type { FileProfileInput } from "../profile.ts";
import {
  sandboxFolderNameLength,
  sandboxFolderPrefix,
} from "../sandbox-folder-name.ts";
import type { BaseFolder } from "./base-folder.ts";
import { fileCommandRunner, shell } from "./file-command.ts";
import { readRecord } from "./record.ts";
import type { SandboxRecord } from "./record.ts";
import { isWithin, withCanonicalParent } from "./workspace.ts";

export interface SandboxAccess {
  readonly network: boolean;
  readonly writeWorkspace: boolean;
  readonly workspaceRoot: string;
}

class FoldersNotRemoved extends Data.TaggedError("FoldersNotRemoved")<{
  readonly folders: readonly string[];
  readonly stderr: string;
}> {
  override get message() {
    return `seatbelt: cannot remove ${this.folders.map((folder) => JSON.stringify(folder)).join(", ")}: ${this.stderr.trim()}`;
  }
}

const ownName = new RegExp(
  `^${sandboxFolderPrefix}[\\dA-Za-z]{${sandboxFolderNameLength}}$`,
  "u"
);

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

export const makeRoot = Effect.fnUntraced(function* makeRootFolder(
  base: string
) {
  const fs = yield* FileSystem.FileSystem;

  return yield* fs.realPath(
    yield* fs.makeTempDirectory({
      directory: base,
      prefix: sandboxFolderPrefix,
    })
  );
});

const ownedRoot = Effect.fnUntraced(function* findOwnedRoot(
  base: BaseFolder,
  id: string
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const real = yield* Effect.option(base());

  const named =
    Option.isSome(real) &&
    path.isAbsolute(id) &&
    path.dirname(id) === real.value &&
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

const isIntact = Effect.fnUntraced(function* intact(
  config: SeatbeltConfig,
  root: string
) {
  const path = yield* Path.Path;
  const { home, temp, workspace } = yield* foldersOf(config, root);

  const inRoot = isWithin(path, root, workspace);

  const [homeType, tempType, workspaceType, appleDouble] = yield* Effect.all([
    typeIfThere(home),
    typeIfThere(temp),
    typeIfThere(workspace),
    typeIfThere(path.join(path.dirname(root), `._${path.basename(root)}`)),
  ]);

  return (
    Option.isNone(appleDouble) &&
    (!inRoot || Option.contains(workspaceType, "Directory")) &&
    [homeType, tempType].every(
      (type) => Option.getOrElse(type, () => "Directory") === "Directory"
    )
  );
});

export const existingRoot = Effect.fnUntraced(function* findExistingRoot(
  config: SeatbeltConfig,
  base: BaseFolder,
  id: string
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  if (!(yield* ownedRoot(base, id)) || !(yield* isIntact(config, id))) {
    return Option.none<SandboxRecord>();
  }

  const workspace = Option.isSome(config.dir)
    ? yield* Effect.option(fs.realPath(config.dir.value))
    : Option.some(path.join(id, "workspace"));

  return (yield* readRecord(id)).pipe(
    Option.filter(
      (record) =>
        Option.contains(workspace, record.workspace) &&
        record.removeOnDestroy === config.removeOnDestroy
    )
  );
});

export const removeFolders = Effect.fnUntraced(function* remove(
  folders: readonly string[],
  kept?: FileProfileInput["kept"]
) {
  const own = yield* Effect.all(folders.map(withCanonicalParent));

  const removeOwn = fileCommandRunner(
    fileProfile({
      kept,
      folders: own,
      linkFree: [],
      pinned: [],
      unreadable: [],
    }),
    "/"
  );

  yield* removeOwn(
    shell('chmod -R u+rwx -- "$@" 2>/dev/null; rm -rf -- "$@"', own)
  ).pipe(
    Effect.filterOrFail(
      ({ exitCode }) => exitCode === 0,
      ({ stderr }) => new FoldersNotRemoved({ folders: own, stderr })
    )
  );
});
