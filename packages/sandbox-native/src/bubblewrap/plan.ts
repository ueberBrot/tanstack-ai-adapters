import * as Arr from "effect/Array";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Filter from "effect/Filter";
import { pipe } from "effect/Function";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";

import { patternRegex, RulesRefused } from "../platform/rules.ts";
import type { FileProfileInput } from "../platform/rules.ts";
import { isRealFolder } from "../workspace/disk.ts";
import { pathOnDisk } from "../workspace/links.ts";
import type { Placeholder } from "./placeholders.ts";
import { hostSockets, isReachable, outermostClosed } from "./sockets.ts";
import { isBelow, isIn, typeLookup, walkTo } from "./walk.ts";
import type { TypeOf } from "./walk.ts";

type Place =
  | { readonly _tag: "Absent"; readonly keep: boolean }
  | { readonly _tag: "Hidden" }
  | { readonly _tag: "Link"; readonly to: string }
  | { readonly _tag: "Other" }
  | { readonly _tag: "Private" }
  | { readonly _tag: "Read" }
  | { readonly _tag: "Write" };

const { $is, Absent, Hidden, Link, Other, Private, Read, Write } =
  Data.taggedEnum<Place>();

const isWrite = $is("Write");

const isPrivate = $is("Private");

const isAbsent = $is("Absent");

const isHidden = $is("Hidden");

const isOther = $is("Other");

type Places = Map<string, Place>;

export interface PlanInput {
  readonly allowWrite: readonly string[];
  readonly everything: boolean;
  readonly hostPath: string;
  readonly otherSandboxes: readonly string[];
  readonly readOnly?: boolean;
  readonly readable: readonly string[];
  readonly sockets: readonly string[];
  readonly unreadable: readonly string[];
  readonly waypoints: FileProfileInput["waypoints"];
  readonly writable: readonly string[];
  readonly writeDenied: NonNullable<FileProfileInput["writeDenied"]>;
}

const privateFolders = ["/run", "/tmp"];

const byDepth = Order.mapInput(Order.Number, (path: string) => path.length);

const nearest = (places: Places, at: string) =>
  [...places.keys()]
    .filter((above) => isIn(above, at))
    .toSorted(Order.flip(byDepth))
    .map((above) => places.get(above))
    .at(0);

const isOpaque = (place: Place | undefined) =>
  isAbsent(place) || isHidden(place) || isOther(place);

const seal = (places: Places, at: string, except: readonly string[]) => {
  for (const [below, place] of places) {
    if (isBelow(at, below) && isWrite(place) && !except.includes(below)) {
      places.set(below, Read());
    }
  }
};

const programFolders = Effect.fnUntraced(function* foldersOfPath(
  hostPath: string
) {
  const path = yield* Path.Path;

  const program = process.execPath;
  const programFolder = path.dirname(program);

  const shown = [
    ...hostPath
      .split(":")
      .filter(
        (folder) => path.isAbsolute(folder) && !folder.split("/").includes("..")
      )
      .map((folder) => path.resolve(folder)),
    privateFolders.includes(programFolder) ? program : programFolder,
  ].toSorted(byDepth);

  const links = new Map<string, string>();

  for (const at of shown) {
    const real = yield* Effect.option(pathOnDisk(at));

    if (Option.isSome(real)) {
      links.set(at, real.value);
    }
  }

  return links;
});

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

const existing = Effect.fnUntraced(function* existingOf(
  paths: readonly string[]
) {
  const fs = yield* FileSystem.FileSystem;

  return yield* pipe(
    paths,
    Effect.filter((at) => fs.exists(at))
  );
});

const addOwnFolders = Effect.fnUntraced(function* addOwn(
  places: Places,
  {
    allowWrite,
    otherSandboxes,
    readOnly,
    readable,
    writable,
    writeDenied,
  }: PlanInput
) {
  const others = otherSandboxes.filter((other) =>
    writeDenied.roots.some((root) => isBelow(root, other))
  );

  const tagged = [
    [Write, allowWrite],
    [Other, yield* existing(others)],
    [Read, readable],
    [readOnly === true ? Read : Write, writable],
  ] as const;

  for (const [placeOf, folders] of tagged) {
    for (const folder of folders) {
      places.set(folder, placeOf());
    }
  }
});

interface Planner {
  readonly input: PlanInput;
  readonly places: Places;
  readonly programs: ReadonlyMap<string, string>;
  readonly roots: readonly string[];
  readonly typeOf: TypeOf;
}

const protect = (places: Places, at: string) => {
  if (isWrite(nearest(places, at))) {
    places.set(at, Read());
  }
};

const hide = ({ input, places, roots }: Planner, at: string) => {
  const isSeen =
    input.everything ||
    [...roots, ...input.readable].some((root) => isIn(root, at));

  const isShown =
    !isPrivate(nearest(places, at)) ||
    [...places.keys()].some((below) => isBelow(at, below));

  if (isSeen && isShown) {
    places.set(at, Hidden());
  }
};

const deny = Effect.fnUntraced(function* denyPath(
  planner: Planner,
  target: string,
  as: "Hidden" | "Read"
) {
  const { input, places, roots, typeOf } = planner;
  const found = yield* walkTo(typeOf, roots, target);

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
    protect(places, found.at);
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

const denyNames = Effect.fnUntraced(function* denyNamesIn(
  planner: Planner,
  folder: string,
  pattern: string
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { places, roots, typeOf } = planner;
  const found = yield* walkTo(typeOf, roots, folder);

  if (
    !Predicate.isTagged(found, "There") ||
    !Option.contains(yield* typeOf(found.at), "Directory")
  ) {
    yield* deny(planner, folder, "Read");

    return;
  }

  const matches = new RegExp(`^${patternRegex(pattern)}$`, "u");

  const [denied, others] = Arr.partition(
    yield* fs.readDirectory(found.at),
    Filter.fromPredicate((name) => matches.test(name))
  );

  for (const name of denied) {
    const child = path.join(found.at, name);

    if (!Option.contains(yield* typeOf(child), "SymbolicLink")) {
      yield* deny(planner, child, "Read");
    }
  }

  if (isWrite(nearest(places, found.at))) {
    yield* openOthers(
      planner,
      others.map((name) => path.join(found.at, name))
    );

    places.set(found.at, Read());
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

const placeThatHides = Effect.fnUntraced(function* placeOver(
  { places, programs }: Planner,
  at: string,
  socket: string
) {
  const closed = yield* outermostClosed(at, [...places.keys()]);

  if (Option.isNone(closed)) {
    return at;
  }

  return places.has(closed.value) ||
    [...programs].flat().some((folder) => isIn(closed.value, folder))
    ? yield* new RulesRefused({
        message: `bubblewrap: a command could connect to the unix socket ${JSON.stringify(socket)}, and bubblewrap cannot hide it without the folder ${JSON.stringify(closed.value)}, which the sandbox or PATH needs, because your user may not list that folder. Let your user list it, or move the socket`,
      })
    : closed.value;
});

const hideSockets = Effect.fnUntraced(function* hideHostSockets(
  planner: Planner
) {
  const {
    input: { sockets },
    places,
    typeOf,
  } = planner;

  const typeIfSeen: TypeOf = (at) =>
    typeOf(at).pipe(Effect.orElseSucceed(() => Option.none()));

  for (const named of yield* hostSockets) {
    const { at } = yield* walkTo(typeIfSeen, [], named).pipe(
      Effect.orElseSucceed(() => ({ at: named }))
    );

    const place = nearest(places, at);

    if (
      isPrivate(place) ||
      isOpaque(place) ||
      sockets.some((own) => isIn(own, at))
    ) {
      continue;
    }

    const isReached = yield* isReachable(at, (step) =>
      isWrite(nearest(places, step))
    );

    const mayBeSocket = yield* typeOf(at).pipe(
      Effect.map((type) => Option.contains(type, "Socket")),
      Effect.orElseSucceed(() => true)
    );

    if (isReached && mayBeSocket) {
      places.set(yield* placeThatHides(planner, at, named), Hidden());
    }
  }
});

const visible = (places: Places) =>
  [...places]
    .filter(
      ([at]) =>
        ![...places].some(
          ([above, place]) => isBelow(above, at) && isOpaque(place)
        )
    )
    .toSorted(Order.mapInput(Order.String, ([at]) => at));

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

  yield* addOwnFolders(places, input);

  const programs = input.everything
    ? yield* programFolders(input.hostPath)
    : new Map<string, string>();

  addHostPath(places, programs);

  const planner: Planner = {
    typeOf: yield* typeLookup,
    input,
    places,
    programs,
    roots,
  };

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

  return visible(places);
});

export const placeholdersOf = (
  places: Effect.Success<ReturnType<typeof placesOf>>
) =>
  places.flatMap(([at, place]) =>
    isAbsent(place) ? [{ at, keep: place.keep } satisfies Placeholder] : []
  );
