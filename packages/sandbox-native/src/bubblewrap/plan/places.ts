import * as Data from "effect/Data";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";

import { isIn } from "../walk.ts";

export type Place =
  | { readonly _tag: "Absent"; readonly keep: boolean }
  | { readonly _tag: "Hidden" }
  | { readonly _tag: "Link"; readonly to: string }
  | { readonly _tag: "Other"; readonly inWritable: boolean }
  | { readonly _tag: "Private" }
  | { readonly _tag: "Read" }
  | { readonly _tag: "Write" };

export const PlaceOf = Data.taggedEnum<Place>();

export type Places = Map<string, Place>;

const deepestFirst = Order.flip(
  Order.mapInput(Order.Number, (path: string) => path.length)
);

export const nearest = (places: Places, at: string) =>
  [...places.keys()]
    .filter((above) => isIn(above, at))
    .toSorted(deepestFirst)
    .map((above) => places.get(above))
    .at(0);

export const isPrivate = PlaceOf.$is("Private");

export const isOpaque = Predicate.some([
  PlaceOf.$is("Absent"),
  PlaceOf.$is("Hidden"),
  PlaceOf.$is("Other"),
]);
