import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { RulesRefused } from "../platform/rules.ts";
import { placeholderAt } from "./placeholders.ts";

type Found =
  | { readonly _tag: "Blocked" | "There"; readonly at: string }
  | { readonly _tag: "Missing"; readonly at: string; readonly keep: boolean };

interface Step {
  readonly at: string;
  readonly links: number;
  readonly names: readonly string[];
}

const linkLimit = 32;

export const isBelow = (folder: string, path: string) =>
  path !== folder && path.startsWith(folder === "/" ? "/" : `${folder}/`);

export const isIn = (folder: string, path: string) =>
  path === folder || isBelow(folder, path);

export const typeLookup = Effect.gen(function* makeTypeLookup() {
  const fs = yield* FileSystem.FileSystem;
  const known = new Map<string, Option.Option<FileSystem.File.Type>>();

  return Effect.fnUntraced(function* typeOf(at: string) {
    const seen = known.get(at);

    if (seen !== undefined) {
      return seen;
    }

    const type = yield* fs.lstat(at).pipe(
      Effect.map((info) => Option.some(info.type)),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(Option.none<FileSystem.File.Type>())
      )
    );

    known.set(at, type);

    return type;
  });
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

const followLink = Effect.fnUntraced(function* follow(here: Step, next: Step) {
  const fs = yield* FileSystem.FileSystem;
  const to = yield* fs.readLink(next.at);

  return {
    at: to.startsWith("/") ? "/" : here.at,
    links: here.links + 1,
    names: [...to.split("/"), ...next.names],
  } satisfies Step;
});

const stepTo = (path: Path.Path, { at, links, names }: Step) => {
  const [name = "", ...rest] = names;

  return { links, at: path.join(at, name), names: rest } satisfies Step;
};

export const walkTo = Effect.fnUntraced(function* walk(
  typeOf: TypeOf,
  roots: readonly string[],
  target: string
) {
  const path = yield* Path.Path;

  let here: Step = { at: "/", links: 0, names: target.split("/") };

  while (here.names.length > 0) {
    const next: Step = stepTo(path, here);
    const type = yield* typeOf(next.at);

    if (Option.isNone(type)) {
      return yield* missingAt(roots, here.at, next.at);
    }

    if (type.value === "SymbolicLink") {
      if (
        here.links >= linkLimit ||
        roots.some((root) => isBelow(root, next.at))
      ) {
        return yield* refusedLink(target, next.at);
      }

      here = yield* followLink(here, next);
    } else if (type.value === "Directory" || next.names.length === 0) {
      here = next;
    } else {
      return { _tag: "Blocked", at: next.at } satisfies Found;
    }
  }

  return Option.contains(yield* typeOf(here.at), "Directory")
    ? yield* lastFolder(roots, here.at)
    : ({ _tag: "There", at: here.at } satisfies Found);
});
