import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { readRecord } from "../seatbelt/record.ts";
import type { SandboxRecord } from "../seatbelt/record.ts";
import type { BaseFolder } from "./baseFolder.ts";
import { folderIdentity, foldersOf, removeFolders } from "./folders.ts";
import type { SeatbeltConfig } from "./options.ts";
import {
  sandboxFolderNameLength,
  sandboxFolderPrefix,
} from "./sandboxFolderName.ts";

const ownName = new RegExp(
  `^${sandboxFolderPrefix}[\\dA-Za-z]{${sandboxFolderNameLength}}$`,
  "u"
);

const recordAt = Effect.fnUntraced(function* recordOfOwnRoot(
  base: BaseFolder,
  id: string
) {
  const path = yield* Path.Path;
  const real = yield* Effect.option(base());

  const owned =
    path.isAbsolute(id) &&
    Option.contains(real, path.dirname(id)) &&
    ownName.test(path.basename(id));

  return owned ? yield* readRecord(id) : Option.none<SandboxRecord>();
});

const assess = Effect.fnUntraced(function* matchRecord(
  config: SeatbeltConfig,
  record: SandboxRecord
) {
  const fs = yield* FileSystem.FileSystem;

  const [root, workspace] = yield* Effect.all([
    folderIdentity(record.root),
    folderIdentity(record.workspace),
  ]);

  const sameMount = Option.isNone(config.dir)
    ? record.mount === "Clone"
    : record.mount === "Direct" &&
      Option.contains(
        yield* Effect.option(fs.realPath(config.dir.value)),
        record.workspace
      );

  const agrees = sameMount && record.removeOnDestroy === config.removeOnDestroy;

  return {
    own: Option.contains(root, record.rootFolder),
    whole: agrees && Option.contains(workspace, record.workspaceFolder),
  };
});

const typeIfThere = Effect.fnUntraced(function* typeOf(folder: string) {
  const fs = yield* FileSystem.FileSystem;

  return yield* fs.lstat(folder).pipe(
    Effect.map((info) => Option.some(info.type)),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(Option.none<FileSystem.File.Type>())
    )
  );
});

const isIntact = Effect.fnUntraced(function* intact(record: SandboxRecord) {
  const path = yield* Path.Path;
  const { home, root, temp } = yield* foldersOf(record.root, Option.none());

  const [homeType, tempType, appleDouble] = yield* Effect.all([
    typeIfThere(home),
    typeIfThere(temp),
    typeIfThere(path.join(path.dirname(root), `._${path.basename(root)}`)),
  ]);

  return (
    Option.isNone(appleDouble) &&
    [homeType, tempType].every(
      (type) => Option.getOrElse(type, () => "Directory") === "Directory"
    )
  );
});

export const resumableRecord = Effect.fnUntraced(function* findResumable(
  config: SeatbeltConfig,
  base: BaseFolder,
  id: string
) {
  const record = yield* recordAt(base, id);

  if (Option.isNone(record)) {
    return record;
  }

  const { own, whole } = yield* assess(config, record.value);

  return own && whole && (yield* isIntact(record.value))
    ? record
    : Option.none<SandboxRecord>();
});

const removeRoot = Effect.fnUntraced(function* removeUnlessReplaced({
  root,
  rootFolder,
}: SandboxRecord) {
  if (Option.contains(yield* folderIdentity(root), rootFolder)) {
    yield* removeFolders([root]);
  }
});

export const removeRecorded = Effect.fnUntraced(function* removeLeftovers(
  config: SeatbeltConfig,
  base: BaseFolder,
  known: Option.Option<SandboxRecord>,
  id: string
) {
  const found = Option.isSome(known) ? known : yield* recordAt(base, id);

  if (Option.isNone(found)) {
    return;
  }

  const record = found.value;
  const { own, whole } = yield* assess(config, record);

  if (!own) {
    return;
  }

  const { home, temp, workspace } = yield* foldersOf(
    record.root,
    Option.some(record.workspace)
  );

  if (record.mount === "Clone" && !record.removeOnDestroy) {
    yield* removeFolders([temp, home]);

    return;
  }

  if (whole && record.mount === "Direct" && record.removeOnDestroy) {
    yield* removeFolders([workspace]);
  }

  yield* removeRoot(record);
});
