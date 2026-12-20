import type { Folder, EventType } from "./folders.ts";

export type Saying = "all" | "folders";

export type Notes = Map<string | null, EventType>;

const mostNoted = 256;
const noted = new Map<Folder, Notes>();
const says = new Map<Folder, Saying>();

const notesFor = (folder: Folder) => {
  let names = noted.get(folder);

  if (names === undefined) {
    names = new Map();

    noted.set(folder, names);

    for (
      let at: Folder | undefined = folder;
      at !== undefined;
      at = at.parent
    ) {
      at.notedBelow += 1;
    }
  }

  return names;
};

const isKnown = (folder: Folder, name: string | null) =>
  name !== null && folder.folders.has(name);

const noteWhole = (folder: Folder, names: Notes) => {
  if (names.has(null)) {
    return;
  }

  for (const each of names.keys()) {
    if (!isKnown(folder, each)) {
      names.delete(each);
    }
  }

  names.set(null, "change");
};

const coversAll = (folder: Folder, names: Notes, name: string) =>
  !isKnown(folder, name) &&
  (names.has(null) || (!names.has(name) && names.size >= mostNoted));

const record = (folder: Folder, name: string | null, type: EventType) => {
  const names = notesFor(folder);

  if (name === null) {
    noteWhole(folder, names);
  } else if (coversAll(folder, names, name)) {
    noteWhole(folder, names);

    return;
  }

  if (names.get(name) !== "rename") {
    names.set(name, type);
  }
};

export const note = (
  folder: Folder,
  name: string | null,
  type: EventType = "rename",
  saying?: Saying
) => {
  record(folder, name, type);

  if (saying !== undefined && says.get(folder) !== "all") {
    says.set(folder, saying);
  }
};

export const needsRecheck = (folder: Folder, name: string) => {
  const names = noted.get(folder);

  return names !== undefined && (names.has(name) || names.has(null));
};

export const unnote = (folder: Folder) => {
  const names = noted.get(folder);

  if (names === undefined) {
    return null;
  }

  const saying = says.get(folder);

  noted.delete(folder);

  says.delete(folder);

  for (let at: Folder | undefined = folder; at !== undefined; at = at.parent) {
    at.notedBelow -= 1;
  }

  return { names, saying };
};

const deleteLast = (names: Notes, name: string, fd: number | null) =>
  fd !== null && names.delete(name) && names.size === 0;

export const resolveNote = (
  parent: Folder,
  name: string,
  fd: number | null,
  type?: EventType
) => {
  const names = noted.get(parent);

  if (names === undefined) {
    return type;
  }

  const kind = names.get(name) === "rename" ? "rename" : type;

  if (deleteLast(names, name, fd)) {
    unnote(parent);
  }

  return kind;
};
