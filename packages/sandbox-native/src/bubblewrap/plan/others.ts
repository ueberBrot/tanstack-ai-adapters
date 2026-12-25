import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Filter from "effect/Filter";
import { pipe } from "effect/Function";
import * as Path from "effect/Path";

import { existing, isBelow, isIn } from "../walk.ts";
import type { PlanInput } from "./input.ts";
import type { SecondPaths } from "./mounts.ts";
import { isPrivate, nearest } from "./places.ts";
import type { Places } from "./places.ts";

export const foldersOfOthers = Effect.fnUntraced(function* othersToHide(
  places: Places,
  secondPaths: SecondPaths,
  {
    allowWrite,
    everything,
    otherSandboxes,
    readable,
    writable,
    writeDenied: { roots },
  }: PlanInput
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const own = [...allowWrite, ...readable, ...writable];

  const [inRoots, outside] = Arr.partition(
    otherSandboxes.flatMap((other) => [other, ...secondPaths(other).same]),
    Filter.fromPredicate((other) => roots.some((root) => isBelow(root, other)))
  );

  const mayBeSeen = outside.filter(
    (other) =>
      everything &&
      !isPrivate(nearest(places, other)) &&
      !own.some((folder) => isIn(other, folder))
  );

  const live = yield* pipe(
    mayBeSeen,
    Effect.filter((other) =>
      fs
        .exists(path.join(other, "tmp"))
        .pipe(
          Effect.catchReason("PlatformError", "PermissionDenied", () =>
            Effect.succeed(false)
          )
        )
    )
  );

  return [...(yield* existing(inRoots)), ...live];
});
