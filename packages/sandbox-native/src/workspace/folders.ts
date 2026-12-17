import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { pipe } from "effect/Function";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { fileCommandRunner, shell } from "../platform/fileCommand.ts";
import { Platform } from "../platform/platform.ts";
import type { SandboxRecord } from "../platform/record.ts";
import { withCanonicalParent } from "./disk.ts";

export const sandboxFolderName = {
  prefix: "tanstack-sandbox-",
  randomLength: 6,
};

export interface SandboxAccess {
  readonly adapter: SandboxRecord["adapter"];
  readonly network: boolean;
  readonly writeWorkspace: boolean;
  readonly workspaceRoot: string;
}

class FoldersNotRemoved extends Data.TaggedError("FoldersNotRemoved")<{
  readonly folders: readonly string[];
  readonly provider: string;
  readonly stderr: string;
}> {
  override get message() {
    return `${this.provider}: cannot remove ${this.folders.map((folder) => JSON.stringify(folder)).join(", ")}: ${this.stderr.trim()}`;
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

const identityOf = ({ birthtime, dev, ino }: FileSystem.File.Info) => {
  const born = Option.match(birthtime, {
    onNone: () => 0,
    onSome: (time) => time.getTime(),
  });

  return ino.pipe(Option.map((inode) => [dev, inode, born].join(":")));
};

export const folderIdentity = Effect.fnUntraced(function* identity(
  folder: string
) {
  const fs = yield* FileSystem.FileSystem;

  const info = yield* Effect.option(fs.lstat(folder));

  return info.pipe(
    Option.filter(({ type }) => type === "Directory"),
    Option.flatMap(identityOf)
  );
});

export const makeRoot = Effect.fnUntraced(function* makeRootFolder(
  base: string
) {
  const fs = yield* FileSystem.FileSystem;

  return yield* fs.realPath(
    yield* fs.makeTempDirectory({
      directory: base,
      prefix: sandboxFolderName.prefix,
    })
  );
});

export const removeFolders = Effect.fnUntraced(function* remove(
  folders: readonly string[]
) {
  const platform = yield* Platform;
  const own = yield* pipe(folders, Effect.forEach(withCanonicalParent));

  const removeOwn = fileCommandRunner(
    platform.fileCommand({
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
      ({ stderr }) =>
        new FoldersNotRemoved({ folders: own, provider: platform.name, stderr })
    )
  );
});
