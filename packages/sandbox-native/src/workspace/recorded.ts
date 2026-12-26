import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import { pipe } from "effect/Function";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import type { SandboxConfig } from "../platform/options.ts";
import { Platform } from "../platform/platform.ts";
import { networkGrantOf } from "../platform/record.ts";
import type { FolderIdentity, SandboxRecord } from "../platform/record.ts";
import type { BaseFolder } from "./baseFolder.ts";
import { typeIfThere } from "./disk.ts";
import {
  folderIdentity,
  foldersOf,
  removeFolders,
  sandboxFolderName,
} from "./folders.ts";
import { pathOnDisk, withCanonicalParent } from "./links.ts";
import { isWithinOnDisk } from "./paths.ts";
import { refuseUnseen } from "./unseenDir.ts";

const ownName = new RegExp(
  `^${sandboxFolderName.prefix}[\\dA-Za-z]{${sandboxFolderName.randomLength}}$`,
  "u"
);

const roundedByNodeNotByBun = 1;

const shiftedByExFat = 1000;

class SnapshotNotRestored extends Data.TaggedError("SnapshotNotRestored")<{
  readonly id: string;
  readonly provider: string;
  readonly reason: string;
}> {
  override get message() {
    return `${this.provider}: cannot restore the snapshot ${JSON.stringify(this.id)}: ${this.reason}. To start again without it, call destroy({ threadId, runId }) of your defineSandbox() definition`;
  }
}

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
  { born, device, inode }: typeof FolderIdentity.Type
) {
  const { birthTimeMovesBack } = yield* Platform;

  return Option.exists(yield* folderIdentity(folder), (now) => {
    const later = now.born - born;

    return (
      now.device === device &&
      now.inode === inode &&
      (birthTimeMovesBack
        ? later <= shiftedByExFat
        : Math.abs(later) <= roundedByNodeNotByBun)
    );
  });
});

export const pathOfDir = ({ dir }: SandboxConfig) =>
  dir.pipe(Option.map(withCanonicalParent), Effect.transposeOption);

const checkFolders = (record: SandboxRecord) =>
  Effect.all({
    own: isSameFolder(record.root, record.rootFolder),
    sameWorkspace: isSameFolder(record.workspace, record.workspaceFolder),
  });

const isSameMount = (
  { dir, removeOnDestroy }: SandboxConfig,
  record: SandboxRecord,
  leadsTo: Option.Option<string>
) =>
  Match.value(record.mount).pipe(
    Match.when(
      "Clone",
      () => Option.isNone(dir) && record.removeOnDestroy === removeOnDestroy
    ),
    Match.when(
      "Direct",
      () =>
        Option.isSome(dir) &&
        Option.contains(leadsTo, record.workspace) &&
        record.removeOnDestroy === removeOnDestroy
    ),
    Match.when("Fork", () => true),
    Match.when("Snapshot", () => false),
    Match.exhaustive
  );

const assess = Effect.fnUntraced(function* matchRecord(
  config: SandboxConfig,
  record: SandboxRecord
) {
  const path = yield* Path.Path;
  const platform = yield* Platform;
  const { own, sameWorkspace } = yield* checkFolders(record);

  const dir = Option.flatten(yield* Effect.option(pathOfDir(config)));

  const leadsTo = yield* Effect.fromOption(dir).pipe(
    Effect.flatMap(pathOnDisk),
    Effect.option
  );

  const isForkInDir =
    record.mount === "Fork" &&
    Option.exists(leadsTo, (at) =>
      isWithinOnDisk(platform, path, at, record.workspace)
    );

  const whole =
    sameWorkspace && !isForkInDir && isSameMount(config, record, leadsTo);

  const hasBirthTime = record.workspaceFolder.born !== 0;

  return {
    disposable:
      whole && hasBirthTime && record.removeOnDestroy
        ? record.dir.pipe(Option.filter((at) => Option.contains(dir, at)))
        : Option.none<string>(),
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

const isInPlainFile = Effect.fnUntraced(function* appleDouble({
  root,
}: SandboxRecord) {
  const path = yield* Path.Path;
  const platform = yield* Platform;
  const file = path.join(path.dirname(root), `._${path.basename(root)}`);

  return platform.record.isInFolder && Option.isSome(yield* typeIfThere(file));
});

const isIntact = Effect.fnUntraced(function* intact(record: SandboxRecord) {
  const { home, temp } = yield* foldersOf(record.root, Option.none());

  const types = yield* Effect.all([typeIfThere(home), typeIfThere(temp)]);

  return (
    !(yield* isInPlainFile(record)) &&
    types.every(
      (type) => Option.getOrElse(type, () => "Directory") === "Directory"
    )
  );
});

const hasSameNetwork = (
  config: SandboxConfig,
  { networkGrant }: SandboxRecord
) => Equal.equals(networkGrant, networkGrantOf(config));

export const resumableRecord = Effect.fnUntraced(function* findResumable(
  config: SandboxConfig,
  base: BaseFolder,
  id: string
) {
  const record = yield* recordAt(base, id);

  if (Option.isNone(record)) {
    return record;
  }

  if (record.value.network && !hasSameNetwork(config, record.value)) {
    return Option.none<SandboxRecord>();
  }

  const { own, whole } = yield* assess(config, record.value);

  return own && whole && (yield* isIntact(record.value))
    ? record
    : Option.none<SandboxRecord>();
});

const snapshotAt = Effect.fnUntraced(function* recordOfSnapshot(
  base: BaseFolder,
  id: string
) {
  return (yield* recordAt(base, id)).pipe(
    Option.filter(({ mount }) => mount === "Snapshot")
  );
});

export const restorableRecord = Effect.fnUntraced(function* findRestorable(
  config: SandboxConfig,
  base: BaseFolder,
  id: string,
  usesNetwork: (record: SandboxRecord) => boolean
) {
  const { name: provider } = yield* Platform;
  const found = yield* snapshotAt(base, id);

  const refuse = (reason: string) =>
    new SnapshotNotRestored({ id, provider, reason });

  if (Option.isNone(found)) {
    return yield* refuse("it is gone, or it is no snapshot of this baseDir");
  }

  const record = found.value;
  const { own, sameWorkspace } = yield* checkFolders(record);

  if (!own || !sameWorkspace || !(yield* isIntact(record))) {
    return yield* refuse("its folder was changed");
  }

  if (usesNetwork(record) && !hasSameNetwork(config, record)) {
    return yield* refuse(
      "it was made with other network options, so use the same ones"
    );
  }

  return record;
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

const forgetIfGone = Effect.fnUntraced(function* removeRecordOfGone({
  root,
}: SandboxRecord) {
  if (yield* isGone(root)) {
    yield* (yield* Platform).record.remove(root);
  }
});

export const removeSnapshot = Effect.fnUntraced(function* removeOwnSnapshot(
  base: BaseFolder,
  id: string
) {
  const found = yield* snapshotAt(base, id);

  if (Option.isSome(found)) {
    const record = found.value;
    const { own } = yield* checkFolders(record);

    yield* own ? removeRoot(record) : forgetIfGone(record);
  }
});

const mayRemoveDir = Effect.fnUntraced(function* removesDirOfRecord(
  config: SandboxConfig,
  record: SandboxRecord
) {
  const isSameDir = yield* pathOfDir(config).pipe(
    Effect.match({
      onFailure: () => true,
      onSuccess: (dir) => Equal.equals(dir, record.dir),
    })
  );

  return (
    isSameDir &&
    record.mount === "Direct" &&
    record.removeOnDestroy &&
    config.removeOnDestroy
  );
});

const removeDir = Effect.fnUntraced(function* removeUnlessForged(
  record: SandboxRecord,
  dir: string,
  isKnown: boolean
) {
  if (isKnown || !(yield* isInPlainFile(record))) {
    yield* removeFolders([dir], { keepsFlags: true }).pipe(
      Effect.tapError(() =>
        removeRoot(record).pipe(Effect.when(isSymbolicLink(dir)), Effect.ignore)
      )
    );
  }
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

  if (record.mount === "Snapshot") {
    return;
  }

  const { disposable, own } = yield* assess(config, record);

  if (!own) {
    yield* forgetIfGone(record);

    return;
  }

  if (yield* mayRemoveDir(config, record)) {
    yield* pipe(record.dir, Option.map(refuseUnseen), Effect.transposeOption);

    yield* refuseUnseen(record.workspace);
  }

  const { home, temp } = yield* foldersOf(record.root, Option.none());

  if (record.mount === "Clone" && !record.removeOnDestroy) {
    yield* removeFolders([temp, home]);

    return;
  }

  if (Option.isSome(disposable)) {
    yield* removeDir(record, disposable.value, Option.isSome(known));
  }

  yield* removeRoot(record);
});
