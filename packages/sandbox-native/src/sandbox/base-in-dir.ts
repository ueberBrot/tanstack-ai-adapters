import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import type { SeatbeltConfig } from "../options.ts";
import { canonicalPath, isWithinOnDisk } from "./workspace.ts";

class BaseFolderInDir extends Data.TaggedError("BaseFolderInDir")<{
  readonly base: string;
  readonly dir: string;
}> {
  override get message() {
    return `seatbelt: baseDir ${JSON.stringify(this.base)} is dir ${JSON.stringify(this.dir)} or lies in it, and destroy() removes dir with removeOnDestroy: choose a baseDir outside dir`;
  }
}

export const outsideRemovedDir = Effect.fnUntraced(function* checkBase(
  config: SeatbeltConfig,
  base: string
) {
  const path = yield* Path.Path;
  const removed = config.dir.pipe(Option.filter(() => config.removeOnDestroy));

  if (Option.isNone(removed)) {
    return base;
  }

  const dir = removed.value;

  if (isWithinOnDisk(path, yield* canonicalPath(dir), base)) {
    return yield* new BaseFolderInDir({ base, dir });
  }

  return base;
});
