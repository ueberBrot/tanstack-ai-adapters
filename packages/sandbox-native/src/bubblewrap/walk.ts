import * as Cache from "effect/Cache";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";

import { RulesRefused } from "../platform/rules.ts";
import { typeIfThere } from "../workspace/disk.ts";
import { stepFrom } from "../workspace/linkStep.ts";
import type { Walker } from "../workspace/linkStep.ts";
import { placeholderAt } from "./placeholders.ts";

type Found = Data.TaggedEnum<{
  Blocked: { readonly at: string };
  Missing: { readonly at: string; readonly keep: boolean };
  There: { readonly at: string };
}>;

const { Blocked, Missing, There } = Data.taggedEnum<Found>();

export const isBelow = (folder: string, path: string) =>
  path !== folder && path.startsWith(folder === "/" ? "/" : `${folder}/`);

export const isIn = (folder: string, path: string) =>
  path === folder || isBelow(folder, path);

export const typeLookup = Effect.gen(function* createTypeLookup() {
  const known = yield* Cache.make({
    capacity: Number.POSITIVE_INFINITY,
    lookup: typeIfThere,
  });

  return (at: string) => Cache.get(known, at);
});

export type TypeOf = Effect.Success<typeof typeLookup>;

export const isRealFolder = Effect.fnUntraced(function* isFolderWithoutLinks(
  typeOf: TypeOf,
  folder: string
) {
  const names = folder.split("/").filter((name) => name !== "");

  for (const depth of names.keys()) {
    const at = `/${names.slice(0, depth + 1).join("/")}`;

    if (!Option.contains(yield* typeOf(at), "Directory")) {
      return false;
    }
  }

  return true;
});

const missingAt = Effect.fnUntraced(function* firstMissing(
  roots: readonly string[],
  folder: string,
  missing: string
) {
  if (roots.some((root) => isBelow(root, folder))) {
    const { isHeld, keep } = yield* placeholderAt(folder);

    if (isHeld) {
      return Missing({ at: folder, keep });
    }
  }

  return Missing({ at: missing, keep: false });
});

const lastFolder = Effect.fnUntraced(function* placeholderOrFolder(
  roots: readonly string[],
  folder: string
) {
  if (!roots.some((root) => isBelow(root, folder))) {
    return There({ at: folder });
  }

  const { isUsed, keep } = yield* placeholderAt(folder);

  return isUsed ? There({ at: folder }) : Missing({ at: folder, keep });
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

    if (Predicate.isTagged(step, "Missing")) {
      return yield* missingAt(roots, here.at, step.next.at);
    }

    if (Predicate.isTagged(step, "NotFolder")) {
      return Blocked({ at: step.at });
    }

    if (Predicate.isTagged(step, "TooManyLinks")) {
      return yield* refusedLink(written, step.at);
    }

    if (
      Predicate.isTagged(step, "Followed") &&
      roots.some((root) => isBelow(root, step.link))
    ) {
      return yield* refusedLink(written, step.link);
    }

    here = step.next;
  }

  return Option.contains(yield* typeOf(here.at), "Directory")
    ? yield* lastFolder(roots, here.at)
    : There({ at: here.at });
});
