import * as fs from "node:fs";

import { folders } from "./folders.ts";
import type { Entry, EventType, Folder } from "./folders.ts";
import type { Saying } from "./notes.ts";
import { note } from "./notes.ts";

export const afterRepeats = 5;

let isReady = false;

const say = (...line: [] | [EventType, string]) => {
  if (isReady) {
    fs.writeSync(1, `${JSON.stringify(line)}\n`);
  }
};

interface Mark {
  readonly key: string;
  readonly owed: number;
  readonly timer: NodeJS.Timeout;
}

const marks = new Map<string, Mark>();

const mark = (path: string, key: string, owed: number) => {
  clearTimeout(marks.get(path)?.timer);

  const timer = setTimeout(() => {
    marks.delete(path);
  }, afterRepeats);

  marks.set(path, { key, owed, timer });
};

const pay = (path: string, { key, owed, timer }: Mark) => {
  if (owed > 1) {
    marks.set(path, { key, timer, owed: owed - 1 });
  } else {
    clearTimeout(timer);

    marks.delete(path);
  }
};

const sayEarly = (path: string, now: Entry | null) => {
  say("rename", path);

  if (now) {
    mark(path, now.key, (marks.get(path)?.owed ?? 0) + 1);
  }
};

const renamed = (path: string, now: Entry | null, isFound = false) => {
  const known = marks.get(path);

  if (known && now?.isProof === true && known.key === now.key && !isFound) {
    pay(path, known);

    return;
  }

  say("rename", path);

  if (known && now) {
    mark(path, now.key, known.owed);
  }
};

const modified = (path: string, now: Entry | null) => {
  const known = marks.get(path);

  if (known && now && known.key !== now.key) {
    sayEarly(path, now);
  } else {
    say("change", path);
  }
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

  return isRootRename ? "unseen" : "itself";
};

const notedKind = (had: boolean, isOwn: boolean | null) =>
  had || isOwn === true ? "noted" : "unshown";

const ready = () => {
  isReady = true;

  say();
};

const again = (path: string, was: Entry, now: Entry, isFollowed: boolean) => {
  if (was.key === now.key) {
    if (was.version !== now.version) {
      say("change", path);
    }
  } else if (!isFollowed) {
    sayEarly(path, now);
  }
};

const visit = (
  folder: Folder,
  name: string,
  isNewFolder: boolean,
  saying?: Saying
) => {
  const path = folders.below(folder.path, name);

  if (saying === "all") {
    say("rename", path);
  } else if (saying === "folders" && isNewFolder) {
    sayEarly(path, folders.lookAt(folder, name));
  }
};

const isRootName = (folder: Folder, name: string) =>
  folder === folders.top && name === folders.top.ownName;

export const reports = {
  visit,
  isRootName,
  say,
  sayEarly,
  renamed,
  modified,
  ready,
  unreadable,
  absent,
  again,
};
