import * as Cache from "effect/Cache";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { pipe } from "effect/Function";
import * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";
import * as Predicate from "effect/Predicate";

import { recordsFolderName } from "../platform/record.ts";
import { RulesRefused } from "../platform/rules.ts";
import { typeIfThere } from "../workspace/disk.ts";
import { stepFrom } from "../workspace/linkStep.ts";
import type { Walker } from "../workspace/linkStep.ts";
import { placeholderAt } from "./placeholders.ts";

type Found = Data.TaggedEnum<{
  Blocked: { readonly at: string };
  Closed: { readonly at: string };
  Missing: { readonly at: string; readonly keep: boolean };
  There: { readonly at: string };
}>;

const { Blocked, Closed, Missing, There } = Data.taggedEnum<Found>();

export const isBelow = (folder: string, path: string) =>
  path !== folder && path.startsWith(folder === "/" ? "/" : `${folder}/`);

export const isIn = (folder: string, path: string) =>
  path === folder || isBelow(folder, path);

export const existing = Effect.fnUntraced(function* existingOf(
  paths: readonly string[]
) {
  const fs = yield* FileSystem.FileSystem;

  return yield* pipe(
    paths,
    Effect.filter((at) => fs.exists(at))
  );
});

export const typeLookup = Effect.gen(function* createTypeLookup() {
  const known = yield* Cache.make({
    capacity: Number.POSITIVE_INFINITY,
    lookup: typeIfThere,
  });

  return (at: string) => Cache.get(known, at);
});

export type TypeOf = Effect.Success<typeof typeLookup>;

const isWritable = Effect.fnUntraced(function* mayMakeIn(folder: string) {
  const fs = yield* FileSystem.FileSystem;

  return yield* Effect.isSuccess(fs.access(folder, { writable: true }));
});

const closedIfDenied = <A, R>(
  at: string,
  look: Effect.Effect<A, PlatformError.PlatformError, R>
) =>
  look.pipe(
    Effect.catchReason("PlatformError", "PermissionDenied", () =>
      Effect.succeed(Closed({ at }))
    )
  );

const missingAt = Effect.fnUntraced(function* firstMissing(
  roots: readonly string[],
  folder: string,
  missing: string
) {
  if (!roots.some((root) => isIn(root, folder))) {
    return Missing({ at: missing, keep: false });
  }

  if (!roots.includes(folder)) {
    const { isHeld, keep } = yield* placeholderAt(folder);

    if (isHeld) {
      return Missing({ at: folder, keep });
    }
  }

  return (yield* isWritable(folder))
    ? Missing({ at: missing, keep: false })
    : Closed({ at: folder });
});

const lastFolder = Effect.fnUntraced(function* placeholderOrFolder(
  roots: readonly string[],
  folder: string
) {
  if (!roots.some((root) => isBelow(root, folder))) {
    return There({ at: folder });
  }

  const isKept = !(yield* isWritable(folder));

  return yield* placeholderAt(folder).pipe(
    Effect.map(({ isUsed, keep }) =>
      isUsed || isKept ? There({ at: folder }) : Missing({ at: folder, keep })
    ),
    Effect.catchReason("PlatformError", "PermissionDenied", () =>
      Effect.succeed(There({ at: folder }))
    )
  );
});

const refusedLink = (target: string, link: string) => {
  const remedy = target.endsWith(`/${recordsFolderName}`)
    ? "the sandboxes keep their records there, so set XDG_STATE_HOME to a path without that link"
    : "name the path that the link leads to";

  return new RulesRefused({
    message: `bubblewrap: ${JSON.stringify(target)} leads through the symbolic link ${JSON.stringify(link)}, which a command could replace: ${remedy}`,
  });
};

export const walkTo = Effect.fnUntraced(function* walk(
  typeOf: TypeOf,
  roots: readonly string[],
  target: string,
  written: string = target
) {
  let here: Walker = { at: "/", links: 0, names: target.split("/") };

  while (here.names.length > 0) {
    const step = yield* closedIfDenied(here.at, stepFrom(typeOf, here));

    if (Predicate.isTagged(step, "Closed")) {
      return step;
    }

    if (Predicate.isTagged(step, "Missing")) {
      return yield* closedIfDenied(
        here.at,
        missingAt(roots, here.at, step.next.at)
      );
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
