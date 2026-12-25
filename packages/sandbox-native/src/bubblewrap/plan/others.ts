import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { pipe } from "effect/Function";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Record from "effect/Record";

import { RulesRefused } from "../../platform/rules.ts";
import { followLinks } from "../../workspace/links.ts";
import { isBelow, isIn } from "../walk.ts";
import type { RecordedRoot } from "./input.ts";
import { isPrivate, nearest, PlaceOf } from "./places.ts";
import { isClosedOff, isWrite } from "./planner.ts";
import type { Planner } from "./planner.ts";
import { privateFolders } from "./programs.ts";

const { Hidden, Other } = PlaceOf;

const answerLimit = "10 seconds";

export const unanswered = `gave no answer for ${answerLimit}`;

const noAnswer = ({ record, root }: RecordedRoot) =>
  new RulesRefused({
    message: `bubblewrap: the folder of the sandbox ${JSON.stringify(root)} ${unanswered}, so it cannot be hidden from commands. A network drive may hang, also one that holds another sandbox: connect it again or unmount it. Remove the record ${JSON.stringify(record)} only when this sandbox is on that drive and is gone`,
  });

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

const whereItLies = Effect.fnUntraced(function* withLinksFollowed(
  root: string
) {
  const path = yield* Path.Path;

  return yield* followLinks(path.dirname(root)).pipe(
    Effect.map(({ end }) => path.join(end, path.basename(root))),
    Effect.orElseSucceed(() => root)
  );
});

const shownFoldersOf = Effect.fnUntraced(function* shownOf(
  { input, mountOf, needed, places, roots, secondPaths }: Planner,
  sandbox: RecordedRoot
) {
  const path = yield* Path.Path;
  const { everything, readable, writeDenied } = input;
  const mounted = new Set([...readable, ...input.writable]);

  const isInRoots = (at: string) =>
    writeDenied.roots.some((writable) => isBelow(writable, at));

  const isSeenOutside = (at: string) =>
    everything &&
    !isPrivate(nearest(places, at)) &&
    !needed.some((folder) => isIn(at, folder));

  const shownFrom = (root: string) => {
    const { parts, same } = secondPaths(root);

    return [root, ...same, ...parts].filter(
      (at) => !mounted.has(at) && (isInRoots(at) || isSeenOutside(at))
    );
  };

  const isOnOtherDrive = ["/", ...privateFolders, ...roots].every(
    (known) => mountOf(known) !== mountOf(sandbox.root)
  );

  if (isOnOtherDrive && shownFrom(sandbox.root).length === 0) {
    return [];
  }

  const root = yield* whereItLies(sandbox.root);
  const shown = shownFrom(root);

  if (shown.length === 0) {
    return [];
  }

  return (yield* mayBeThere(path.join(root, "tmp"), sandbox))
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
    (sandbox) =>
      shownFoldersOf(planner, sandbox).pipe(
        Effect.timeoutOrElse({
          duration: answerLimit,
          orElse: () => Effect.fail(noAnswer(sandbox)),
        })
      ),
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
      const type = yield* planner.typeOf(at);

      if (Option.contains(type, "Directory")) {
        places.set(at, Other({ inWritable: isWrite(nearest(places, at)) }));
      } else if (Option.isSome(type) && type.value !== "SymbolicLink") {
        places.set(at, Hidden());
      }
    }
  }
});
