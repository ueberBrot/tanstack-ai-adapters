import * as fs from "node:fs";

import { folders } from "./folders.ts";
import type { Folder, Child, EventType } from "./folders.ts";
import type { Saying } from "./notes.ts";
import { note } from "./notes.ts";

export const afterRepeats = 5;

let isReady = false;

const say = (...line: [] | [EventType, string]) => {
  if (isReady) {
    fs.writeSync(1, `${JSON.stringify(line)}\n`);
  }
};

const early = new Map<string, NodeJS.Timeout>();

const sayEarly = (path: string) => {
  say("rename", path);

  const timer = setTimeout(() => {
    if (early.get(path) === timer) {
      early.delete(path);
    }
  }, afterRepeats);

  early.set(path, timer);
};

const unreadable = (folder: Folder, type: EventType, had: boolean) => {
  const isOwn = folders.isRefused ? folders.hasOwnEntry(folder) : false;
  const name = folder.ownName;

  note(folder, name, type);

  if (!had && isOwn === false) {
    return "itself";
  }

  say(type, folders.below(folder.path, name));

  updateNamesake(folder, type, isOwn, had);

  return notedKind(had, isOwn);
};

const updateNamesake = (
  folder: Folder,
  type: EventType,
  isOwn: boolean | null,
  had: boolean
) => {
  if (type === "rename") {
    folder.hasNamesake = isOwn ?? !had;
  } else if (isOwn === true) {
    folder.hasNamesake = true;
  }
};

const absent = (isRootRename: boolean, had: boolean) => {
  if (had) {
    return "gone";
  }

  return isRootRename && !early.delete(folders.top.ownName)
    ? "unseen"
    : "itself";
};

const reported = (
  folder: Folder,
  kind: "entry" | "gone",
  type: EventType,
  path: string
) => {
  if (kind === "gone") {
    if (folder === folders.top) {
      folders.checkTop(type, true);
    }

    return false;
  }

  return type === "rename" && early.delete(path);
};

const notedKind = (had: boolean, isOwn: boolean | null) =>
  had || isOwn === true ? "noted" : "unshown";

const ready = () => {
  isReady = true;

  say();
};

const entry = (
  type: EventType,
  path: string,
  wasSaid: boolean,
  kept: Child | null
) => {
  if (!(wasSaid && kept)) {
    say(type, path);
  }
};

const visit = (path: string, isNewFolder: boolean, saying?: Saying) => {
  if (saying === "all") {
    say("rename", path);
  } else if (saying === "folders" && isNewFolder) {
    sayEarly(path);
  }
};

const isRootName = (folder: Folder, name: string) =>
  folder === folders.top && name === folders.top.ownName;

export const reports = {
  visit,
  isRootName,
  say,
  sayEarly,
  ready,
  unreadable,
  absent,
  reported,
  entry,
};
