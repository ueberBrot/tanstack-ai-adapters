import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

import { linkLimit } from "./disk.ts";

export interface Walker {
  readonly at: string;
  readonly links: number;
  readonly names: readonly string[];
}

export type Step =
  | { readonly _tag: "Entered"; readonly next: Walker }
  | { readonly _tag: "Missing"; readonly next: Walker }
  | { readonly _tag: "Stayed"; readonly next: Walker }
  | { readonly _tag: "Up"; readonly next: Walker }
  | { readonly _tag: "Followed"; readonly link: string; readonly next: Walker }
  | { readonly _tag: "NotFolder"; readonly at: string }
  | { readonly _tag: "TooManyLinks"; readonly at: string };

export type TypeAt = (
  at: string
) => Effect.Effect<
  Option.Option<FileSystem.File.Type>,
  PlatformError.PlatformError,
  FileSystem.FileSystem
>;

export const isLastName = (names: readonly string[]) =>
  names.every((name) => name === "" || name === ".");

const moved = (paths: Path.Path, { at, links, names }: Walker) => {
  const [name = "", ...rest] = names;

  if (name === "" || name === ".") {
    return Option.some<Step>({
      _tag: "Stayed",
      next: { at, links, names: rest },
    });
  }

  return name === ".."
    ? Option.some<Step>({
        _tag: "Up",
        next: { links, at: paths.dirname(at), names: rest },
      })
    : Option.none<Step>();
};

const followed = (link: string, target: string, { at, links, names }: Walker) =>
  ({
    link,
    _tag: "Followed",
    next: {
      at: target.startsWith("/") ? "/" : at,
      links: links + 1,
      names: [...target.split("/"), ...names.slice(1)],
    },
  }) satisfies Step;

export const stepFrom: (
  typeOf: TypeAt,
  here: Walker
) => Effect.Effect<
  Step,
  PlatformError.PlatformError,
  FileSystem.FileSystem | Path.Path
> = Effect.fnUntraced(function* step(typeOf, here) {
  const paths = yield* Path.Path;
  const move = moved(paths, here);

  if (Option.isSome(move)) {
    return move.value;
  }

  const [name = "", ...rest] = here.names;
  const next = paths.join(here.at, name);
  const type = yield* typeOf(next);
  const entered = { at: next, links: here.links, names: rest };

  if (Option.isNone(type)) {
    return { _tag: "Missing", next: entered } satisfies Step;
  }

  if (type.value === "SymbolicLink") {
    if (here.links >= linkLimit) {
      return { _tag: "TooManyLinks", at: next } satisfies Step;
    }

    const fs = yield* FileSystem.FileSystem;

    return followed(next, yield* fs.readLink(next), here);
  }

  return type.value === "Directory" || rest.length === 0
    ? ({ _tag: "Entered", next: entered } satisfies Step)
    : ({ _tag: "NotFolder", at: next } satisfies Step);
});
