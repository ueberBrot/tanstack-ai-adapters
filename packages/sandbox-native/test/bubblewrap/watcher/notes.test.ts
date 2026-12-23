import { describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import type {
  Child,
  EventType,
  Folder,
} from "../../../../../programs/bubblewrap/folders.ts";
import {
  needsRecheck,
  note,
  resolveNote,
  unnote,
} from "../../../../../programs/bubblewrap/notes.ts";

const Place = Schema.Literals([0, 1, 2, 3]);

const Name = Schema.Literals(["followed", "a", "b"]);

const Type = Schema.Literals(["rename", "change"]);

const Step = Schema.Union([
  Schema.Struct({
    do: Schema.Literal("note"),
    name: Name,
    place: Place,
    type: Type,
  }),
  Schema.Struct({
    do: Schema.Literal("noteWhole"),
    place: Place,
    saying: Schema.Literals(["all", "folders"]),
    type: Type,
  }),
  Schema.Struct({ do: Schema.Literal("noteMany"), place: Place }),
  Schema.Struct({ do: Schema.Literal("open"), name: Name, place: Place }),
  Schema.Struct({ do: Schema.Literal("refuse"), name: Name, place: Place }),
  Schema.Struct({ do: Schema.Literal("take"), place: Place }),
]);

const many = Array.from({ length: 300 }, (_, at) => `many-${at}`);

const identity = { dev: 0n, ino: 0n, isProof: true, key: "" };

const childOf = (parent: Folder, ownName: string) => {
  const child: Child = {
    identity,
    ownName,
    parent,
    folders: new Map(),
    hasNamesake: false,
    notedBelow: 0,
    path: "",
  };

  parent.folders.set(ownName, child);

  return child;
};

const tree = () => {
  const root: Folder = {
    identity,
    folders: new Map(),
    hasNamesake: false,
    notedBelow: 0,
    ownName: "root",
    path: "",
  };

  const left = childOf(root, "followed");
  const right = childOf(root, "right");
  const below = childOf(left, "followed");

  return [root, left, right, below];
};

interface Wanted {
  readonly folder: Folder;
  readonly names: Map<string, EventType>;
  saying?: "all" | "folders";
  whole?: EventType;
}

const stronger = (known: EventType | undefined, type: EventType) =>
  known === "rename" ? known : type;

const isNoted = ({ names, whole }: Wanted) =>
  names.size > 0 || whole !== undefined;

const forget = (wanted: Wanted) => {
  delete wanted.saying;

  delete wanted.whole;

  wanted.names.clear();
};

const isKept = ({ folder, whole }: Wanted, name: string, isRight: boolean) =>
  isRight || (whole !== undefined && !folder.folders.has(name));

const takesWhatIsNoted = (wanted: Wanted) => {
  const taken = unnote(wanted.folder);

  const isRight = [
    (taken !== null) === isNoted(wanted),
    taken?.names.get(null) === wanted.whole,
    taken?.saying === wanted.saying,
    (taken?.names.size ?? 0) <= 256 + 2,
    ...[...wanted.names].map(([name, type]) =>
      isKept(wanted, name, taken?.names.get(name) === type)
    ),
  ].every(Boolean);

  forget(wanted);

  return isRight;
};

const resolves = (wanted: Wanted, name: string, isOpen: boolean) => {
  const type = resolveNote(wanted.folder, name, isOpen ? 1 : null, "change");

  const isRight = isKept(
    wanted,
    name,
    type === (wanted.names.get(name) ?? "change")
  );

  if (isOpen) {
    wanted.names.delete(name);

    if (!isNoted(wanted)) {
      forget(wanted);
    }
  }

  return isRight;
};

const perform = (wanted: Wanted, step: (typeof Step)["Type"]) => {
  switch (step.do) {
    case "note": {
      const { name, type } = step;

      note(wanted.folder, name, type);

      wanted.names.set(name, stronger(wanted.names.get(name), type));

      return true;
    }

    case "noteWhole": {
      note(wanted.folder, null, step.type, step.saying);

      wanted.whole = stronger(wanted.whole, step.type);

      wanted.saying = wanted.saying === "all" ? "all" : step.saying;

      return true;
    }

    case "noteMany": {
      for (const name of many) {
        note(wanted.folder, name);
      }

      wanted.whole ??= "change";

      return true;
    }

    case "open": {
      return resolves(wanted, step.name, true);
    }

    case "refuse": {
      return resolves(wanted, step.name, false);
    }

    case "take": {
      return takesWhatIsNoted(wanted);
    }

    default: {
      return step;
    }
  }
};

const isIn = (folder: Folder, above: Folder): boolean =>
  folder === above ||
  (folder.parent !== undefined && isIn(folder.parent, above));

const looksAtEachAgain = ({ folder, names }: Wanted) =>
  [...names.keys()].every((name) => needsRecheck(folder, name));

const countsNoted = (all: readonly Wanted[]) =>
  all.every(
    ({ folder: above }) =>
      above.notedBelow ===
      all.filter((each) => isNoted(each) && isIn(each.folder, above)).length
  );

describe("the notes of the watcher program", () => {
  it.prop(
    "keep each entry with its strongest event until it is looked at again, and count the folders with notes",
    [Schema.Array(Step).check(Schema.isMinLength(40), Schema.isMaxLength(80))],
    ([steps]) => {
      const all = tree().map(
        (folder) => ({ folder, names: new Map() }) satisfies Wanted
      );

      return steps.every((step) => {
        const wanted = all[step.place];

        return (
          wanted !== undefined &&
          perform(wanted, step) &&
          all.every(looksAtEachAgain) &&
          countsNoted(all)
        );
      });
    },
    { arbitrary: { runs: 300 } }
  );
});
