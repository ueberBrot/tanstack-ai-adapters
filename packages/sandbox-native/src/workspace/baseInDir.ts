import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import type { SandboxConfig } from "../platform/options.ts";
import { Platform } from "../platform/platform.ts";
import { writtenBaseFolder } from "./baseFolder.ts";
import { canonicalPath } from "./links.ts";
import { isWithinOnDisk, lookupOf } from "./paths.ts";

class BaseFolderInDir extends Data.TaggedError("BaseFolderInDir")<{
  readonly base: string;
  readonly dir: string;
  readonly provider: string;
}> {
  override get message() {
    return `${this.provider}: baseDir ${JSON.stringify(this.base)} is dir ${JSON.stringify(this.dir)} or lies in it, and with removeOnDestroy destroy() removes that folder or the link to it: choose a baseDir outside dir`;
  }
}

export const outsideRemovedDir = Effect.fnUntraced(function* checkBase(
  config: SandboxConfig,
  base: string
) {
  const path = yield* Path.Path;
  const removed = config.dir.pipe(Option.filter(() => config.removeOnDestroy));

  if (Option.isNone(removed)) {
    return base;
  }

  const dir = removed.value;
  const platform = yield* Platform;
  const real = yield* canonicalPath(dir);

  const { folders, waypoints } = yield* lookupOf(
    yield* writtenBaseFolder(config)
  );

  const needed = [base, ...folders, ...waypoints.map(({ at }) => at)];

  if (needed.some((at) => isWithinOnDisk(platform, path, real, at))) {
    return yield* new BaseFolderInDir({
      provider: platform.name,
      base,
      dir,
    });
  }

  return base;
});
