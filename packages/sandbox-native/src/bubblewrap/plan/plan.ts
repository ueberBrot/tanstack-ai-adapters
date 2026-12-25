import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Filter from "effect/Filter";
import { pipe } from "effect/Function";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";

import { patternRegex, RulesRefused } from "../../platform/rules.ts";
import { isRealFolder } from "../../workspace/disk.ts";
import { pathOnDisk } from "../../workspace/links.ts";
import type { Placeholder } from "../placeholders.ts";
import { hostSockets, isConnectable } from "../sockets.ts";
import { existing, isBelow, isIn, typeLookup, walkTo } from "../walk.ts";
import type { TypeOf } from "../walk.ts";
import type { PlanInput } from "./input.ts";
import { mountedTwice } from "./mounts.ts";
import { hideOthers } from "./others.ts";
import { isOpaque, isPrivate, nearest, PlaceOf } from "./places.ts";
import type { Places } from "./places.ts";
import { hide, isClosedOff, isWrite, protect } from "./planner.ts";
import type { DeniedAs, Planner } from "./planner.ts";
import { privateFolders, programFolders } from "./programs.ts";

const { $is, Absent, Hidden, Link, Private, Read, Write } = PlaceOf;

const isAbsent = $is("Absent");

const isOther = $is("Other");

const madeByBubblewrap = ["/dev", "/proc"];

const seal = (places: Places, at: string, except: readonly string[]) => {
  for (const [below, place] of places) {
    if (isBelow(at, below) && isWrite(place) && !except.includes(below)) {
      places.set(below, Read());
    }
  }
};

const addHostPath = (places: Places, programs: ReadonlyMap<string, string>) => {
  const isPrivateAt = (at: string) => isPrivate(nearest(places, at));

  const links = [...programs].filter(([at]) => isPrivateAt(at));

  for (const [, real] of links) {
    if (isPrivateAt(real)) {
      places.set(real, Read());
    }
  }

  for (const [at, to] of links) {
    if (to !== at && isPrivateAt(at)) {
      places.set(at, Link({ to }));
    }
  }
};

const refuseMoved = Effect.fnUntraced(function* realRoots(
  roots: readonly string[]
) {
  yield* Effect.forEach(
    roots,
    (root) =>
      pathOnDisk(root).pipe(
        Effect.filterOrFail(
          (real) => real === root,
          () =>
            new RulesRefused({
              message: `bubblewrap: ${JSON.stringify(root)} no longer leads to the folder it led to when the sandbox was made`,
            })
        )
      ),
    { discard: true }
  );
});

const addOwnFolders = (
  places: Places,
  { allowWrite, readOnly, readable, writable }: PlanInput
) => {
  const tagged = [
    [Write, allowWrite],
    [Read, readable],
    [readOnly === true ? Read : Write, writable],
  ] as const;

  for (const [placeOf, folders] of tagged) {
    for (const folder of folders) {
      places.set(folder, placeOf());
    }
  }
};

const close = Effect.fnUntraced(function* closeAround(
  planner: Planner,
  target: string,
  folder: string
) {
  if (planner.roots.includes(folder)) {
    yield* new RulesRefused({
      message: `bubblewrap: ${JSON.stringify(target)} is denied to commands, and bubblewrap cannot do that without the folder ${JSON.stringify(folder)}, which the sandbox needs, because your user may not list or write that folder. Give your user these rights`,
    });
  }

  protect(planner, folder);
});

const denyFound = Effect.fnUntraced(function* denyWhereFound(
  planner: Planner,
  target: string,
  found: Effect.Success<ReturnType<typeof walkTo>>,
  as: DeniedAs
) {
  const { input, places } = planner;

  if (Predicate.isTagged(found, "Closed")) {
    yield* close(planner, target, found.at);

    return;
  }

  if (Predicate.isTagged(found, "Missing")) {
    if (isWrite(nearest(places, found.at))) {
      places.set(found.at, Absent({ keep: found.keep }));
    }

    return;
  }

  const isThere = Predicate.isTagged(found, "There");

  if (isThere) {
    seal(places, found.at, input.writeDenied.except);
  }

  if (isThere && as === "Hidden") {
    hide(planner, found.at);
  } else {
    protect(planner, found.at);
  }
});

const reaching = (second: string) =>
  `reach a denied path at ${JSON.stringify(second)}, where it is mounted again`;

const deny = Effect.fnUntraced(function* denyPath(
  planner: Planner,
  target: string,
  as: DeniedAs
) {
  const { roots, secondPaths, typeOf } = planner;
  const found = yield* walkTo(typeOf, roots, target);

  yield* denyFound(planner, target, found, as);

  const { ofMountsInside, parts, same } = secondPaths(found.at);

  for (const second of [...same, ...parts, ...ofMountsInside]) {
    if (!(yield* isClosedOff(planner, second, as, reaching(second)))) {
      yield* denyFound(
        planner,
        second,
        yield* walkTo(typeOf, roots, second),
        as
      );
    }
  }
});

const openOthers = Effect.fnUntraced(function* openOthersIn(
  { places, typeOf }: Planner,
  children: readonly string[]
) {
  for (const child of children) {
    const type = yield* typeOf(child);

    if (
      !places.has(child) &&
      Option.isSome(type) &&
      type.value !== "SymbolicLink"
    ) {
      places.set(child, Write());
    }
  }
});

const denyNamesIn = Effect.fnUntraced(function* denyMatchesIn(
  planner: Planner,
  folder: string,
  pattern: string
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { places, typeOf } = planner;
  const matches = new RegExp(`^${patternRegex(pattern)}$`, "u");

  const names = yield* fs.readDirectory(folder).pipe(
    Effect.asSome,
    Effect.catchReason(
      "PlatformError",
      "PermissionDenied",
      () => Effect.succeedNone
    )
  );

  if (Option.isNone(names)) {
    yield* close(planner, path.join(folder, pattern), folder);

    return;
  }

  const [denied, others] = Arr.partition(
    names.value,
    Filter.fromPredicate((name) => matches.test(name))
  );

  for (const name of denied) {
    const child = path.join(folder, name);

    if (!Option.contains(yield* typeOf(child), "SymbolicLink")) {
      yield* deny(planner, child, "Read");
    }
  }

  if (isWrite(nearest(places, folder))) {
    yield* openOthers(
      planner,
      others.map((name) => path.join(folder, name))
    );

    places.set(folder, Read());
  }
});

const denyNames = Effect.fnUntraced(function* denyNamesOf(
  planner: Planner,
  folder: string,
  pattern: string
) {
  const { places, roots, secondPaths, typeOf } = planner;
  const found = yield* walkTo(typeOf, roots, folder);

  if (
    !Predicate.isTagged(found, "There") ||
    !Option.contains(yield* typeOf(found.at), "Directory")
  ) {
    yield* deny(planner, folder, "Read");

    return;
  }

  const writableSeconds = secondPaths(found.at).same.filter((second) =>
    isWrite(nearest(places, second))
  );

  yield* denyNamesIn(planner, found.at, pattern);

  for (const second of writableSeconds) {
    if (!(yield* isClosedOff(planner, second, "Read", reaching(second)))) {
      yield* denyNamesIn(planner, second, pattern);
    }
  }
});

const denyWrites = Effect.fnUntraced(function* denyWritesOf(planner: Planner) {
  const path = yield* Path.Path;
  const { paths, patterns, roots } = planner.input.writeDenied;

  for (const root of patterns.length === 0 ? [] : roots) {
    if (!(yield* isRealFolder(planner.typeOf, root))) {
      continue;
    }

    for (const pattern of patterns) {
      const target = path.join(root, pattern);

      yield* pattern.includes("*")
        ? denyNames(planner, path.dirname(target), path.basename(target))
        : deny(planner, target, "Read");
    }
  }

  yield* Effect.forEach(paths, (target) => deny(planner, target, "Read"), {
    discard: true,
  });
});

const pinFoldersAbove = Effect.fnUntraced(function* pinFolders({
  input: { waypoints },
  places,
  roots,
  typeOf,
}: Planner) {
  const path = yield* Path.Path;

  const isDirectory = Effect.fnUntraced(function* isFolder(at: string) {
    return Option.contains(yield* typeOf(at), "Directory");
  });

  const passed = yield* pipe(
    waypoints,
    Effect.forEach(({ at, written }) => walkTo(typeOf, roots, at, written))
  );

  for (const at of [
    ...[...places.keys()].map((place) => path.dirname(place)),
    ...passed.map((found) => found.at),
  ]) {
    for (
      let folder = at;
      roots.some((root) => isBelow(root, folder));
      folder = path.dirname(folder)
    ) {
      if (
        isWrite(nearest(places, folder)) &&
        !places.has(folder) &&
        (yield* isDirectory(folder))
      ) {
        places.set(folder, Write());
      }
    }
  }
});

const hideSocket = Effect.fnUntraced(function* hideSocketAt(
  planner: Planner,
  at: string,
  named: string
) {
  const { input, places, typeOf } = planner;
  const place = nearest(places, at);

  if (
    isPrivate(place) ||
    isOpaque(place) ||
    input.sockets.some((own) => isIn(own, at))
  ) {
    return;
  }

  const isReached = yield* isConnectable(at, (step) =>
    isWrite(nearest(places, step))
  );

  const mayBeSocket = yield* typeOf(at).pipe(
    Effect.map((type) => Option.contains(type, "Socket")),
    Effect.orElseSucceed(() => true)
  );

  if (!isReached || !mayBeSocket) {
    return;
  }

  if (
    !(yield* isClosedOff(
      planner,
      at,
      "Hidden",
      `connect to the unix socket ${JSON.stringify(named)}`
    ))
  ) {
    places.set(at, Hidden());
  }
});

const hideSockets = Effect.fnUntraced(function* hideHostSockets(
  planner: Planner
) {
  const typeIfSeen: TypeOf = (at) =>
    planner.typeOf(at).pipe(Effect.orElseSucceed(() => Option.none()));

  for (const named of yield* hostSockets) {
    const { at } = yield* walkTo(typeIfSeen, [], named).pipe(
      Effect.orElseSucceed(() => ({ at: named }))
    );

    for (const socket of [at, ...planner.secondPaths(at).same]) {
      yield* hideSocket(planner, socket, named);
    }
  }
});

const visible = (places: Places, own: readonly string[]) => {
  const isShownIn = (above: string, at: string) =>
    own.some((folder) => isBelow(above, folder) && isIn(folder, at));

  return [...places]
    .filter(
      ([at]) =>
        ![...places].some(
          ([above, place]) =>
            isBelow(above, at) &&
            isOpaque(place) &&
            !(isOther(place) && isShownIn(above, at))
        )
    )
    .toSorted(Order.mapInput(Order.String, ([at]) => at));
};

export const placesOf = Effect.fnUntraced(function* plan(given: PlanInput) {
  const places: Places = new Map();

  const input: PlanInput = {
    ...given,
    allowWrite: yield* existing(given.allowWrite),
  };

  const roots = [...input.allowWrite, ...input.writable];

  yield* refuseMoved(roots);

  if (input.everything) {
    for (const folder of privateFolders) {
      places.set(folder, Private());
    }
  }

  const everySecondPath = yield* mountedTwice;

  addOwnFolders(places, input);

  const programs = input.everything
    ? yield* programFolders(input.hostPath)
    : new Map<string, string>();

  addHostPath(places, programs);

  const needed = [...roots, ...input.readable, ...[...programs].flat()];

  const isHideable = (at: string) =>
    !needed.some((folder) => isIn(at, folder)) &&
    !madeByBubblewrap.some((folder) => isIn(folder, at));

  const planner: Planner = {
    secondPaths: (at) => {
      const { ofMountsInside, parts, same } = everySecondPath(at);

      return {
        ofMountsInside: ofMountsInside.filter(isHideable),
        parts: parts.filter(isHideable),
        same: same.filter(isHideable),
      };
    },
    typeOf: yield* typeLookup,
    input,
    needed,
    places,
    roots,
  };

  yield* hideOthers(planner);

  yield* denyWrites(planner);

  yield* Effect.forEach(
    input.unreadable,
    (target) => deny(planner, target, "Hidden"),
    { discard: true }
  );

  if (input.everything) {
    yield* hideSockets(planner);
  }

  yield* pinFoldersAbove(planner);

  return visible(places, [...roots, ...input.readable]);
});

export const placeholdersOf = (
  places: Effect.Success<ReturnType<typeof placesOf>>
) =>
  places.flatMap(([at, place]) =>
    isAbsent(place) ? [{ at, keep: place.keep } satisfies Placeholder] : []
  );
