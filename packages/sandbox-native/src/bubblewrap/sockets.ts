import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { isBelow } from "./walk.ts";

const betweenPaths = /\n(?:\S+:(?: [\dA-F]+){5} +\d+ ?|$)/u;

export const hostSockets = Effect.gen(function* readSocketTable() {
  const fs = yield* FileSystem.FileSystem;

  const table = yield* fs
    .readFileString("/proc/net/unix")
    .pipe(Effect.orElseSucceed(() => ""));

  return new Set(table.split(betweenPaths).filter((at) => at.startsWith("/")));
});

const listedAndEntered = new Set([5, 7]);

const opensToRoot = ({ gid, mode, uid }: FileSystem.File.Info) => {
  const groups = [process.getegid?.(), ...(process.getgroups?.() ?? [])];
  const isOfGroup = groups.some((own) => Option.contains(gid, own));
  const others = isOfGroup ? 0o010 : 0o001;
  const place = Option.contains(uid, 0) ? 0o100 : others;

  return listedAndEntered.has(Math.floor(mode / place) % 8);
};

const isOpen = Effect.fnUntraced(
  function* opensToBubblewrap(folder: string) {
    const fs = yield* FileSystem.FileSystem;

    yield* fs.access(`${folder}/.`, { readable: true });

    return process.getuid?.() !== 0 || opensToRoot(yield* fs.lstat(folder));
  },
  Effect.orElseSucceed(() => false)
);

export const outermostClosed = Effect.fnUntraced(function* closedFolderAbove(
  at: string,
  mounted: readonly string[]
) {
  const path = yield* Path.Path;

  let closed = Option.none<string>();

  for (
    let folder = path.dirname(at);
    folder !== path.dirname(folder) &&
    !mounted.some((place) => isBelow(folder, place));
    folder = path.dirname(folder)
  ) {
    if (!(yield* isOpen(folder))) {
      closed = Option.some(folder);
    }
  }

  return closed;
});
