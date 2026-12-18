import * as Cache from "effect/Cache";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { RulesRefused } from "../platform/rules.ts";
import { typeIfThere } from "../workspace/disk.ts";
import { stepFrom } from "../workspace/linkStep.ts";
import type { Walker } from "../workspace/linkStep.ts";
import { placeholderAt } from "./placeholders.ts";

type Found =
  | { readonly _tag: "Blocked" | "There"; readonly at: string }
  | { readonly _tag: "Missing"; readonly at: string; readonly keep: boolean };

export const isBelow = (folder: string, path: string) =>
  path !== folder && path.startsWith(folder === "/" ? "/" : `${folder}/`);

export const isIn = (folder: string, path: string) =>
  path === folder || isBelow(folder, path);

export const typeLookup = Effect.gen(function* makeTypeLookup() {
  const known = yield* Cache.make({
    capacity: Number.POSITIVE_INFINITY,
    lookup: typeIfThere,
  });

  return (at: string) => Cache.get(known, at);
});

export type TypeOf = Effect.Success<typeof typeLookup>;

const missingAt = Effect.fnUntraced(function* firstMissing(
  roots: readonly string[],
  folder: string,
  missing: string
) {
  if (roots.some((root) => isBelow(root, folder))) {
    const { isHeld, keep } = yield* placeholderAt(folder);

    if (isHeld) {
      return { _tag: "Missing", at: folder, keep } satisfies Found;
    }
  }

  return { _tag: "Missing", at: missing, keep: false } satisfies Found;
});

const lastFolder = Effect.fnUntraced(function* placeholderOrFolder(
  roots: readonly string[],
  folder: string
) {
  if (!roots.some((root) => isBelow(root, folder))) {
    return { _tag: "There", at: folder } satisfies Found;
  }

  const { isUsed, keep } = yield* placeholderAt(folder);

  return (
    isUsed
      ? { _tag: "There", at: folder }
      : { _tag: "Missing", at: folder, keep }
  ) satisfies Found;
});

const refusedLink = (target: string, link: string) =>
  new RulesRefused({
    message: `bubblewrap: ${JSON.stringify(target)} leads through the symbolic link ${JSON.stringify(link)}, which a command could replace: name the path that the link leads to`,
  });

export const walkTo = Effect.fnUntraced(function* walk(
  typeOf: TypeOf,
  roots: readonly string[],
  target: string,
  written: string = target
) {
  let here: Walker = { at: "/", links: 0, names: target.split("/") };

  while (here.names.length > 0) {
    const step = yield* stepFrom(typeOf, here);

    if (step._tag === "Missing") {
      return yield* missingAt(roots, here.at, step.next.at);
    }

    if (step._tag === "NotFolder") {
      return { _tag: "Blocked", at: step.at } satisfies Found;
    }

    if (step._tag === "TooManyLinks") {
      return yield* refusedLink(written, step.at);
    }

    if (
      step._tag === "Followed" &&
      roots.some((root) => isBelow(root, step.link))
    ) {
      return yield* refusedLink(written, step.link);
    }

    here = step.next;
  }

  return Option.contains(yield* typeOf(here.at), "Directory")
    ? yield* lastFolder(roots, here.at)
    : ({ _tag: "There", at: here.at } satisfies Found);
});
