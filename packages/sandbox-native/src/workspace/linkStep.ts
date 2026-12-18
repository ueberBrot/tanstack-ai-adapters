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

type Step =
  | { readonly _tag: "Entered"; readonly next: Walker }
  | { readonly _tag: "Missing"; readonly next: Walker }
  | { readonly _tag: "Stayed"; readonly next: Walker }
  | { readonly _tag: "Up"; readonly next: Walker }
  | { readonly _tag: "Followed"; readonly link: string; readonly next: Walker }
  | { readonly _tag: "NotFolder"; readonly at: string }
  | { readonly _tag: "TooManyLinks"; readonly at: string };

type TypeOf = (
  at: string
) => Effect.Effect<
  Option.Option<FileSystem.File.Type>,
  PlatformError.PlatformError,
  FileSystem.FileSystem
>;

export const isLastName = (names: readonly string[]) =>
  names.every((name) => name === "" || name === ".");

export const stepFrom: (
  typeOf: TypeOf,
  here: Walker
) => Effect.Effect<
  Step,
  PlatformError.PlatformError,
  FileSystem.FileSystem | Path.Path
> = Effect.fnUntraced(function* step(typeOf, { at, links, names }) {
  const paths = yield* Path.Path;
  const [name = "", ...rest] = names;

  if (name === "" || name === ".") {
    return { _tag: "Stayed", next: { at, links, names: rest } } satisfies Step;
  }

  if (name === "..") {
    return {
      _tag: "Up",
      next: { links, at: paths.dirname(at), names: rest },
    } satisfies Step;
  }

  const next = paths.join(at, name);
  const type = yield* typeOf(next);
  const entered = { links, at: next, names: rest };

  if (Option.isNone(type)) {
    return { _tag: "Missing", next: entered } satisfies Step;
  }

  if (type.value === "SymbolicLink") {
    if (links >= linkLimit) {
      return { _tag: "TooManyLinks", at: next } satisfies Step;
    }

    const fs = yield* FileSystem.FileSystem;
    const target = yield* fs.readLink(next);

    return {
      _tag: "Followed",
      link: next,
      next: {
        at: target.startsWith("/") ? "/" : at,
        links: links + 1,
        names: [...target.split("/"), ...rest],
      },
    } satisfies Step;
  }

  return type.value === "Directory" || rest.length === 0
    ? ({ _tag: "Entered", next: entered } satisfies Step)
    : ({ _tag: "NotFolder", at: next } satisfies Step);
});
