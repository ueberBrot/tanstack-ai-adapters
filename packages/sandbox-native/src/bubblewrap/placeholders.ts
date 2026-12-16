import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

const holdOf = {
  keep: "tanstack-sandbox-keep-",
  remove: "tanstack-sandbox-hold-",
};

const standInMode = 0o1700;

export const coverMode = "1555";

const isKeep = (name: string) => name.startsWith(holdOf.keep);

const isHold = (name: string) => isKeep(name) || name.startsWith(holdOf.remove);

export interface Placeholder {
  readonly at: string;
  readonly keep: boolean;
}

export const placeholderAt = Effect.fnUntraced(function* classify(at: string) {
  const fs = yield* FileSystem.FileSystem;
  const { mode } = yield* fs.lstat(at);
  const names = yield* fs.readDirectory(at);
  const isStandIn = mode % 0o2000 === standInMode;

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
        `${keep ? holdOf.keep : holdOf.remove}${crypto.randomUUID()}`
      );

      yield* fs.makeDirectory(held, { mode: standInMode, recursive: true });

      return held;
    }),
    Effect.fnUntraced(function* release(held: string) {
      const fs = yield* FileSystem.FileSystem;

      yield* Effect.ignore(fs.remove(`${held}/`));

      if (!keep) {
        yield* Effect.ignore(fs.remove(`${at}/`));
      }
    })
  );
