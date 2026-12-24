import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

import { linkLimit, withoutDataVolume } from "./disk.ts";

export interface Walker {
  readonly at: string;
  readonly links: number;
  readonly names: readonly string[];
}

export type Step = Data.TaggedEnum<{
  Entered: { readonly next: Walker };
  Missing: { readonly next: Walker };
  Stayed: { readonly next: Walker };
  Up: { readonly next: Walker };
  Followed: { readonly link: string; readonly next: Walker };
  NotFolder: { readonly at: string };
  TooManyLinks: { readonly at: string };
}>;

const { Entered, Followed, Missing, NotFolder, Stayed, TooManyLinks, Up } =
  Data.taggedEnum<Step>();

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
    return Option.some<Step>(Stayed({ next: { at, links, names: rest } }));
  }

  return name === ".."
    ? Option.some<Step>(
        Up({ next: { links, at: paths.dirname(at), names: rest } })
      )
    : Option.none<Step>();
};

const followed = (link: string, target: string, { at, links, names }: Walker) =>
  Followed({
    link,
    next: {
      at: target.startsWith("/") ? "/" : at,
      links: links + 1,
      names: [...target.split("/"), ...names.slice(1)],
    },
  });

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
    return Missing({ next: entered });
  }

  if (type.value === "SymbolicLink") {
    if (here.links >= linkLimit) {
      return TooManyLinks({ at: next });
    }

    const fs = yield* FileSystem.FileSystem;

    return followed(next, yield* fs.readLink(next), here);
  }

  return type.value === "Directory" || rest.length === 0
    ? Entered({ next: { ...entered, at: yield* withoutDataVolume(next) } })
    : NotFolder({ at: next });
});
