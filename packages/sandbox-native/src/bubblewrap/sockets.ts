import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

export const hostSockets = Effect.gen(function* readSocketTable() {
  const fs = yield* FileSystem.FileSystem;

  const table = yield* fs
    .readFileString("/proc/net/unix")
    .pipe(Effect.orElseSucceed(() => ""));

  return new Set(
    table
      .split("\n")
      .map((line) => line.trim().split(/\s+/u).slice(7).join(" "))
      .filter((at) => at.startsWith("/"))
  );
});

const othersMayEnter = /[1357]\d?$/u;

export const canReach = Effect.fnUntraced(function* canEnterFoldersAbove(
  at: string
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const user = process.getuid?.();

  for (
    let folder = path.dirname(at);
    folder !== path.dirname(folder);
    folder = path.dirname(folder)
  ) {
    const info = yield* Effect.option(fs.lstat(folder));

    if (
      Option.isNone(info) ||
      (!Option.contains(info.value.uid, user) &&
        !othersMayEnter.test(info.value.mode.toString(8)))
    ) {
      return false;
    }
  }

  return true;
});
