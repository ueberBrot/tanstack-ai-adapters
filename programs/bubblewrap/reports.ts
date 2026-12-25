import * as fs from "node:fs";

import { folders } from "./folders.ts";
import type { Entry, EventType, Folder } from "./folders.ts";
import type { Saying } from "./notes.ts";
import { note } from "./notes.ts";

export const afterRepeats = 5;

let isReady = false;

const write = (line: readonly string[]) => {
  fs.writeSync(1, `${JSON.stringify(line)}\n`);
};

const say = (type: EventType, path: string) => {
  if (isReady && !folders.isTooLong(path)) {
    write([type, path]);
  }
};

interface Mark {
  readonly entry: Entry;
  readonly owed: number;
  readonly timer: NodeJS.Timeout;
}

const marks = new Map<string, Mark>();

const mark = (path: string, entry: Entry, owed: number) => {
  clearTimeout(marks.get(path)?.timer);

  const timer = setTimeout(() => {
    marks.delete(path);
  }, afterRepeats);

  marks.set(path, { entry, owed, timer });
};

const unmark = (path: string) => {
  clearTimeout(marks.get(path)?.timer);

  marks.delete(path);
};

const isWritten = (was: Entry, now: Entry) =>
  !was.isSettled || was.version !== now.version;

const isChanged = (was: Entry | null, now: Entry) =>
  was === null || was.key !== now.key || isWritten(was, now);

const pay = (path: string, { entry, owed, timer }: Mark, now: Entry) => {
  if (isWritten(entry, now)) {
    say("change", path);
  }

  if (owed > 1) {
    marks.set(path, { timer, entry: now, owed: owed - 1 });
  } else {
    unmark(path);
  }
};

const sayEarly = (path: string, now: Entry | null) => {
  say("rename", path);

  if (now) {
    mark(path, now, (marks.get(path)?.owed ?? 0) + 1);
  } else {
    unmark(path);
  }
};

const sayUnmarked = (type: EventType, path: string) => {
  say(type, path);

  unmark(path);
};

const isMarked = ({ entry }: Mark, now: Entry) =>
  now.isProof && entry.key === now.key;

const renamedMarked = (
  path: string,
  known: Mark,
  now: Entry,
  isFound: boolean
) => {
  if (!isFound && isMarked(known, now)) {
    pay(path, known, now);
  } else {
    say("rename", path);

    mark(path, now, known.owed);
  }
};

const renamed = (path: string, now: Entry | null, isFound = false) => {
  const known = marks.get(path);

  if (known && now) {
    renamedMarked(path, known, now, isFound);
  } else {
    sayUnmarked("rename", path);
  }
};

const isOther = (path: string, now: Entry) => {
  const known = marks.get(path);

  return known !== undefined && known.entry.key !== now.key;
};

const modified = (path: string, now: Entry | null) => {
  if (!now) {
    sayUnmarked("change", path);
  } else if (isOther(path, now)) {
    sayEarly(path, now);
  } else {
    say("change", path);
  }
};

const sayOf = (type: EventType, path: string, now: Entry | null) => {
  if (type === "rename") {
    renamed(path, now);
  } else {
    modified(path, now);
  }
};

const unreadable = (folder: Folder, type: EventType, had: boolean) => {
  const isOwn = folders.isRefused ? folders.hasOwnEntry(folder) : false;
  const name = folder.ownName;

  note(folder, name, type);

  if (!had && isOwn === false) {
    return "itself";
  }

  sayOf(type, folders.below(folder.path, name), folders.lookAt(folder, name));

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

  write([]);
};

const compare = (path: string, was: Entry, now: Entry, isKept: boolean) => {
  if (was.key === now.key) {
    if (isWritten(was, now)) {
      say("change", path);
    }
  } else if (!isKept) {
    sayEarly(path, now);
  }
};

const isTold = (folder: Folder | undefined) =>
  folder !== undefined && folder.isUntold !== true;

const followedAs = (
  before: Folder | undefined,
  after: Folder | undefined,
  isNoted: boolean
) => {
  if (before === after) {
    return isTold(after) ? "told" : "none";
  }

  return isNoted ? "none" : "new";
};

const again = (
  path: string,
  was: Entry | null,
  now: Entry | null,
  followed: ReturnType<typeof followedAs>
) => {
  if (followed === "new") {
    sayEarly(path, now);
  } else if (was && now) {
    compare(path, was, now, followed === "told");
  }
};

const isAwaited = (path: string) => marks.has(path);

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
  followedAs,
  isChanged,
  isAwaited,
};
