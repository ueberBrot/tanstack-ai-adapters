import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { fileProfile } from "../profile.ts";
import type { FileProfileInput } from "../profile.ts";
import { sandboxFolderPrefix } from "../sandbox-folder-name.ts";
import { fileCommandRunner, shell } from "./file-command.ts";
import { withCanonicalParent } from "./workspace.ts";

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

export const foldersOf = Effect.fnUntraced(function* folders(
  root: string,
  workspace: Option.Option<string>
) {
  const path = yield* Path.Path;

  return {
    home: path.join(root, "home"),
    temp: path.join(root, "tmp"),
    workspace: Option.getOrElse(workspace, () => path.join(root, "workspace")),
    root,
  };
});

export const folderIdentity = Effect.fnUntraced(function* identity(
  folder: string
) {
  const fs = yield* FileSystem.FileSystem;

  const info = yield* Effect.option(fs.lstat(folder));

  return info.pipe(
    Option.filter(({ type }) => type === "Directory"),
    Option.flatMap(({ dev, ino }) =>
      ino.pipe(Option.map((inode) => `${dev}:${inode}`))
    )
  );
});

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
    shell(
      String.raw`find "$@" -type d ! -perm -u=rwx -exec chmod u+rwx {} \; 2>/dev/null; rm -rf -- "$@"`,
      own
    )
  ).pipe(
    Effect.filterOrFail(
      ({ exitCode }) => exitCode === 0,
      ({ stderr }) => new FoldersNotRemoved({ folders: own, stderr })
    )
  );
});
