import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { RulesRefused } from "../../platform/rules.ts";
import { isReachable, outermostClosed } from "../sockets.ts";
import { isBelow, isIn } from "../walk.ts";
import type { TypeOf } from "../walk.ts";
import type { PlanInput } from "./input.ts";
import type { Mounts } from "./mounts.ts";
import { isOpaque, isPrivate, nearest, PlaceOf } from "./places.ts";
import type { Places } from "./places.ts";

const { $is, Hidden, Read } = PlaceOf;

export const isWrite = $is("Write");

export interface Planner {
  readonly input: PlanInput;
  readonly mountOf: Mounts["mountOf"];
  readonly needed: readonly string[];
  readonly places: Places;
  readonly roots: readonly string[];
  readonly secondPaths: Mounts["secondPaths"];
  readonly typeOf: TypeOf;
}

export type DeniedAs = "Hidden" | "Read";

export const protect = ({ places }: Planner, at: string) => {
  if (isWrite(nearest(places, at))) {
    places.set(at, Read());
  }
};

const isSeen = ({ input, roots }: Planner, at: string) =>
  input.everything ||
  [...roots, ...input.readable].some((root) => isIn(root, at));

export const hide = (planner: Planner, at: string) => {
  const { places } = planner;

  const isShown =
    !isPrivate(nearest(places, at)) ||
    [...places.keys()].some((below) => isBelow(at, below));

  if (isSeen(planner, at) && isShown) {
    places.set(at, Hidden());
  }
};

export const isClosedOff = Effect.fnUntraced(function* closeAround(
  planner: Planner,
  at: string,
  as: DeniedAs,
  threat: string
) {
  const { needed, places } = planner;
  const place = nearest(places, at);

  const isReached = yield* isReachable(at, (step) =>
    isWrite(nearest(places, step))
  );

  if (isOpaque(place) || !isReached) {
    return true;
  }

  const closed = yield* outermostClosed(at, [...places.keys()]);

  if (Option.isNone(closed)) {
    return false;
  }

  if (as === "Hidden" ? !isSeen(planner, at) : !isWrite(place)) {
    return true;
  }

  if (needed.some((folder) => isIn(closed.value, folder))) {
    return yield* new RulesRefused({
      message: `bubblewrap: a command could ${threat}, and bubblewrap cannot stop that without the folder ${JSON.stringify(closed.value)}, which the sandbox or PATH needs, because your user may not list that folder. Let your user list it, or choose another place for one of them`,
    });
  }

  if (as === "Hidden") {
    hide(planner, closed.value);
  } else {
    protect(planner, closed.value);
  }

  return true;
});
