import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { pipe } from "effect/Function";
import * as Path from "effect/Path";
import * as Record from "effect/Record";

import { RulesRefused } from "../../platform/rules.ts";
import { isBelow, isIn } from "../walk.ts";
import type { RecordedRoot } from "./input.ts";
import { isPrivate, nearest, PlaceOf } from "./places.ts";
import { isClosedOff, isWrite } from "./planner.ts";
import type { Planner } from "./planner.ts";

const { Other } = PlaceOf;

const mayBeThere = Effect.fnUntraced(function* exists(
  at: string,
  { record, root }: RecordedRoot
) {
  const fs = yield* FileSystem.FileSystem;

  return yield* fs.exists(at).pipe(
    Effect.catchReason("PlatformError", "BadResource", () =>
      Effect.succeed(false)
    ),
    Effect.catchReason("PlatformError", "PermissionDenied", () =>
      Effect.succeed(true)
    ),
    Effect.mapError(
      ({ message }) =>
        new RulesRefused({
          message: `bubblewrap: the sandbox ${JSON.stringify(root)} cannot be hidden from commands, because its folder cannot be read: ${message}. Remove the record ${JSON.stringify(record)} when that sandbox is gone`,
        })
    )
  );
});

const shownFoldersOf = Effect.fnUntraced(function* shownOf(
  { input, places, secondPaths }: Planner,
  sandbox: RecordedRoot
) {
  const path = yield* Path.Path;
  const { allowWrite, everything, readable, writable, writeDenied } = input;
  const { parts, same } = secondPaths(sandbox.root);
  const mounted = [...readable, ...writable];

  const isInRoots = (at: string) =>
    writeDenied.roots.some((root) => isBelow(root, at));

  const isSeenOutside = (at: string) =>
    everything &&
    !isPrivate(nearest(places, at)) &&
    ![...allowWrite, ...mounted].some((folder) => isIn(at, folder));

  const shown = [sandbox.root, ...same, ...parts].filter(
    (at) => !mounted.includes(at) && (isInRoots(at) || isSeenOutside(at))
  );

  if (shown.length === 0) {
    return [];
  }

  return (yield* mayBeThere(path.join(sandbox.root, "tmp"), sandbox))
    ? shown
    : yield* pipe(
        shown.filter(isInRoots),
        Effect.filter((at) => mayBeThere(at, sandbox))
      );
});

export const hideOthers = Effect.fnUntraced(function* hideFoldersOfOthers(
  planner: Planner
) {
  const path = yield* Path.Path;
  const { input, places } = planner;

  const shown = yield* Effect.forEach(
    input.otherSandboxes,
    (sandbox) => shownFoldersOf(planner, sandbox),
    { concurrency: 16 }
  );

  const siblings = Arr.groupBy(Arr.dedupe(shown.flat()), path.dirname);

  for (const folders of Record.values(siblings)) {
    const [first] = folders;

    if (
      yield* isClosedOff(
        planner,
        first,
        "Hidden",
        `reach the folder ${JSON.stringify(first)} of another sandbox`
      )
    ) {
      continue;
    }

    for (const at of folders) {
      places.set(at, Other({ inWritable: isWrite(nearest(places, at)) }));
    }
  }
});
