import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import type { SandboxConfig } from "../platform/options.ts";
import { Platform } from "../platform/platform.ts";
import type { SandboxRecord } from "../platform/record.ts";
import type { BaseFolder } from "./baseFolder.ts";
import { typeIfThere, withCanonicalParent } from "./disk.ts";
import {
  folderIdentity,
  foldersOf,
  removeFolders,
  sandboxFolderName,
} from "./folders.ts";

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

const isSameFolder = Effect.fnUntraced(function* sameFolder(
  folder: string,
  recorded: string
) {
  const { birthTimeMovesBack } = yield* Platform;
  const [device, inode, born = "0"] = recorded.split(":");

  return Option.exists(yield* folderIdentity(folder), (identity) => {
    const [deviceNow, inodeNow, bornNow = "0"] = identity.split(":");
    const later = Number(bornNow) - Number(born);

    return (
      deviceNow === device &&
      inodeNow === inode &&
      (birthTimeMovesBack ? later : Math.abs(later)) <= roundedByNodeNotByBun
    );
  });
});

export const pathOfDir = ({ dir }: SandboxConfig) =>
  dir.pipe(Option.map(withCanonicalParent), Effect.transposeOption);

const assess = Effect.fnUntraced(function* matchRecord(
  config: SandboxConfig,
  record: SandboxRecord
) {
  const fs = yield* FileSystem.FileSystem;

  const [own, sameWorkspace] = yield* Effect.all([
    isSameFolder(record.root, record.rootFolder),
    isSameFolder(record.workspace, record.workspaceFolder),
  ]);

  const dir = Option.flatten(yield* Effect.option(pathOfDir(config)));

  const leadsTo = yield* Effect.fromOption(dir).pipe(
    Effect.flatMap(fs.realPath),
    Effect.option
  );

  const sameMount = Option.isNone(config.dir)
    ? record.mount === "Clone"
    : record.mount === "Direct" && Option.contains(leadsTo, record.workspace);

  const agrees = sameMount && record.removeOnDestroy === config.removeOnDestroy;

  const whole = agrees && sameWorkspace;

  return {
    disposable: dir.pipe(
      Option.filter(
        (at) =>
          whole &&
          Option.contains(record.dir, at) &&
          record.removeOnDestroy &&
          !record.workspaceFolder.endsWith(noBirthTime)
      )
    ),
    own,
    whole,
  };
});

const isGone = (folder: string) =>
  typeIfThere(folder).pipe(
    Effect.map(Option.isNone),
    Effect.orElseSucceed(() => false)
  );

const isSymbolicLink = (path: string) =>
  typeIfThere(path).pipe(
    Effect.map(Option.exists((type) => type === "SymbolicLink"))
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
  if (yield* isSameFolder(root, rootFolder)) {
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

  const { home, temp } = yield* foldersOf(record.root, Option.none());

  if (record.mount === "Clone" && !record.removeOnDestroy) {
    yield* removeFolders([temp, home]);

    return;
  }

  if (Option.isSome(disposable)) {
    const dir = disposable.value;

    yield* removeFolders([dir]).pipe(
      Effect.tapError(() =>
        removeRoot(record).pipe(Effect.when(isSymbolicLink(dir)))
      )
    );
  }

  yield* removeRoot(record);
});
