import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { fileCommandRunner, shell } from "../platform/fileCommand.ts";
import { Platform } from "../platform/platform.ts";
import type { FolderIdentity, SandboxRecord } from "../platform/record.ts";
import { withCanonicalParent } from "./links.ts";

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

  return ino.pipe(
    Option.map(
      (inode) =>
        ({ device: dev, born, inode }) satisfies typeof FolderIdentity.Type
    )
  );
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

export const createRoot = Effect.fnUntraced(function* createRootFolder(
  base: string
) {
  const fs = yield* FileSystem.FileSystem;

  return yield* withCanonicalParent(
    yield* fs.makeTempDirectory({
      directory: base,
      prefix: sandboxFolderName.prefix,
    })
  );
});

const openScript = `for at; do [ -L "$at" ] || chmod u+rwx -- "$at"; done; for run in -execdir -exec; do find "$@" -type d ! -perm -u=rwx "$run" chmod u+rwx {} ';' && break; done`;

const removeScript = `remove() {
  rm -rf -- "$@" || return
  for at; do
    found=$(LC_ALL=C ls -d -- "$at" 2>&1) || case $found in *": No such file or directory" | *": Not a directory") continue ;; esac
    printf 'still there: %s\\n' "$found" >&2
    return 1
  done
}`;

export const removeFolders = Effect.fnUntraced(function* remove(
  folders: readonly string[],
  { keepsFlags = false }: { readonly keepsFlags?: boolean } = {}
) {
  const platform = yield* Platform;

  const removeOwn = fileCommandRunner(
    platform.fileCommand({
      folders,
      pinned: [],
      unreadable: [],
      waypoints: [],
    }),
    "/"
  );

  yield* removeOwn(
    shell(
      `${removeScript}
{ ${openScript}; remove "$@"; } 2>/dev/null || { { ${platform.fileTools.unlock(keepsFlags)}; } 2>/dev/null; remove "$@"; }`,
      folders
    )
  ).pipe(
    Effect.filterOrFail(
      ({ exitCode }) => exitCode === 0,
      ({ stderr }) =>
        new FoldersNotRemoved({ provider: platform.name, folders, stderr })
    )
  );
});
