import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type { BaseFolder } from "./baseFolder.ts";
import {
  folderIdentity,
  foldersOf,
  removeFolders,
  sandboxFolderName,
} from "./folders.ts";
import type { SandboxConfig } from "./options.ts";
import { Platform } from "./platform.ts";

export class RecordNotWritten extends Data.TaggedError("RecordNotWritten")<{
  readonly provider: string;
  readonly root: string;
  readonly stderr: string;
}> {
  override get message() {
    return `${this.provider}: cannot write the record of ${JSON.stringify(this.root)}: ${this.stderr.trim()}`;
  }
}

const RecordFields = Schema.Struct({
  mount: Schema.Literals(["Clone", "Direct"]),
  network: Schema.Boolean,
  removeOnDestroy: Schema.Boolean,
  root: Schema.String,
  rootFolder: Schema.String,
  workspace: Schema.String,
  workspaceFolder: Schema.String,
  workspaceRoot: Schema.String,
  writeWorkspace: Schema.Boolean,
});

export type SandboxRecord = typeof RecordFields.Type;

export const RecordJson = Schema.fromJsonString(RecordFields);

const ownName = new RegExp(
  `^${sandboxFolderName.prefix}[\\dA-Za-z]{${sandboxFolderName.randomLength}}$`,
  "u"
);

const noBirthTime = ":0";

const roundedByNodeNotByBun = 1;

const recordAt = Effect.fnUntraced(function* recordOfOwnRoot(
  base: BaseFolder,
  id: string
) {
  const path = yield* Path.Path;
  const platform = yield* Platform;
  const real = yield* Effect.option(base());

  const owned =
    path.isAbsolute(id) &&
    Option.contains(real, path.dirname(id)) &&
    ownName.test(path.basename(id));

  return owned ? yield* platform.record.read(id) : Option.none<SandboxRecord>();
});

const isSameFolder = (found: Option.Option<string>, recorded: string) => {
  const [device, inode, born = "0"] = recorded.split(":");

  return Option.exists(found, (identity) => {
    const [deviceNow, inodeNow, bornNow = "0"] = identity.split(":");

    return (
      deviceNow === device &&
      inodeNow === inode &&
      Math.abs(Number(bornNow) - Number(born)) <= roundedByNodeNotByBun
    );
  });
};

const assess = Effect.fnUntraced(function* matchRecord(
  config: SandboxConfig,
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

  const whole = agrees && isSameFolder(workspace, record.workspaceFolder);

  return {
    disposable:
      whole &&
      record.mount === "Direct" &&
      record.removeOnDestroy &&
      !record.workspaceFolder.endsWith(noBirthTime),
    own: isSameFolder(root, record.rootFolder),
    whole,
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

const isGone = (folder: string) =>
  typeIfThere(folder).pipe(
    Effect.map(Option.isNone),
    Effect.orElseSucceed(() => false)
  );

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
  config: SandboxConfig,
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
  if (isSameFolder(yield* folderIdentity(root), rootFolder)) {
    yield* removeFolders([root]);
  }

  yield* (yield* Platform).record.remove(root);
});

export const removeRecorded = Effect.fnUntraced(function* removeLeftovers(
  config: SandboxConfig,
  base: BaseFolder,
  known: Option.Option<SandboxRecord>,
  id: string
) {
  const found = Option.isSome(known) ? known : yield* recordAt(base, id);

  if (Option.isNone(found)) {
    return;
  }

  const record = found.value;
  const { disposable, own } = yield* assess(config, record);

  if (!own) {
    if (yield* isGone(record.root)) {
      yield* (yield* Platform).record.remove(record.root);
    }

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

  if (disposable) {
    yield* removeFolders([workspace]);
  }

  yield* removeRoot(record);
});
