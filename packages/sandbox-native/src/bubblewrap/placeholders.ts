import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { refuseClosed } from "../platform/closedFolder.ts";

const holdOf = {
  keep: "tanstack-sandbox-keep-",
  remove: "tanstack-sandbox-hold-",
};

export const standInMode = 0o1700;

const holdId = SecureRandom.SecureRandom.use((random) => random.uuidV4()).pipe(
  Effect.provide(SecureRandom.layerWebCrypto)
);

export const coverMode = "1555";

const isMarked = (mode: number) => mode % 0o2000 === standInMode;

const isKeep = (name: string) => name.startsWith(holdOf.keep);

const isHold = (name: string) => isKeep(name) || name.startsWith(holdOf.remove);

const isStandInFolder = Effect.fnUntraced(function* isStandInFolder(
  folder: string
) {
  const fs = yield* FileSystem.FileSystem;
  const { mode } = yield* fs.lstat(folder);

  return isMarked(mode);
});

export interface Placeholder {
  readonly at: string;
  readonly keep: boolean;
}

export const placeholderAt = Effect.fnUntraced(function* classify(at: string) {
  const fs = yield* FileSystem.FileSystem;
  const { mode } = yield* fs.lstat(at);
  const names = yield* fs.readDirectory(at);
  const isStandIn = isMarked(mode);

  return {
    isHeld: (isStandIn || names.length > 0) && names.every(isHold),
    isUsed: !names.every(isHold),
    keep: !isStandIn && (names.length === 0 || names.some(isKeep)),
  };
});

export const hold = ({ at, keep }: Placeholder) =>
  Effect.acquireRelease(
    Effect.gen(function* holdFolder() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      const held = path.join(
        at,
        `${keep ? holdOf.keep : holdOf.remove}${yield* holdId}`
      );

      yield* fs
        .makeDirectory(held, { mode: standInMode, recursive: true })
        .pipe(refuseClosed("bubblewrap", at, keep ? at : path.dirname(at)));

      return held;
    }),
    Effect.fnUntraced(function* release(held: string) {
      const fs = yield* FileSystem.FileSystem;

      const hasModes = yield* isStandInFolder(held).pipe(
        Effect.orElseSucceed(() => true)
      );

      yield* Effect.ignore(fs.remove(`${held}/`));

      const isOurs = yield* isStandInFolder(at).pipe(
        Effect.orElseSucceed(() => false)
      );

      if (isOurs || !(hasModes || keep)) {
        yield* Effect.ignore(fs.remove(`${at}/`));
      }
    })
  );
