import * as fs from "node:fs";

import { folders } from "./folders.ts";
import type { Child, Folder, EventType } from "./folders.ts";
import { note, needsRecheck, unnote, resolveNote } from "./notes.ts";
import type { Notes, Saying } from "./notes.ts";
import { reports, afterRepeats } from "./reports.ts";

const isBun = process.versions["bun"] !== undefined;
const left: (["scan", Folder, Saying] | ["recheck", Folder])[] = [];
const later: [Folder, string, "rename" | "detached" | "locked"][] = [];

const unfollow = (folder: Folder) => {
  const closing = [folder];

  while (closing.length > 0) {
    const next = closing.pop();

    if (!next) {
      break;
    }

    next.isClosed = true;

    next.watcher?.close();

    folders.forget(next);

    unnote(next);

    for (const child of next.folders.values()) {
      closing.push(child);
    }
  }
};

const retryRename = (folder: Folder, name: string | null) => {
  if (name !== null && name !== "." && !needsRecheck(folder, name)) {
    later.push([folder, name, "rename"]);
  }
};

const watch = (folder: Folder, fd: number) => {
  folder.watcher = fs.watch(folders.inFd(fd), (type, name) => {
    changed(folder, type, name);

    if (isBun && type === "rename") {
      retryRename(folder, name);
    }

    retry();
  });

  folder.watcher.on("error", folders.end);

  return folder.watcher;
};

const removeChild = (parent: Folder, name: string) => {
  const known = parent.folders.get(name);

  if (known) {
    unfollow(known);

    parent.folders.delete(name);
  }
};

const follow = (
  parent: Folder,
  name: string,
  identity: Folder["identity"],
  fd: number,
  kind?: EventType
) => {
  const folder: Child = {
    identity,
    parent,
    folders: new Map(),
    hasNamesake: false,
    notedBelow: 0,
    ownName: name,
    path: folders.below(parent.path, name),
  };

  folders.keep(folder, fd);

  if (!folders.unlessSkipped(() => watch(folder, fd))) {
    folders.forget(folder);

    if (isBun && !folders.isRefused) {
      later.push([parent, name, "detached"]);
    }

    folders.top.isUnreached = true;

    note(parent, name, kind);

    return null;
  }

  parent.folders.set(name, folder);

  return { found: folder, kept: null };
};

const inaccessible = (parent: Folder, name: string, isLocked: boolean) => {
  if (isBun && isLocked) {
    later.push([parent, name, "locked"]);
  }

  removeChild(parent, name);
};

const replaceChild = (
  parent: Folder,
  name: string,
  fd: number,
  kind?: EventType
) => {
  const identity = folders.identityAt(fd);
  const known = parent.folders.get(name);

  if (known && folders.isSame(known.identity, identity, kind)) {
    fs.closeSync(fd);

    return { kept: known, found: null };
  }

  removeChild(parent, name);

  return follow(parent, name, identity, fd, kind);
};

const refresh = (parent: Folder, name: string, type?: EventType) => {
  const opened = folders.openChild(parent, name);

  if (opened === null || opened.isNoted) {
    note(parent, name, type);

    return null;
  }

  const { fd, isLocked } = opened;
  const kind = resolveNote(parent, name, fd, type);

  if (fd === null) {
    inaccessible(parent, name, isLocked);

    return null;
  }

  return replaceChild(parent, name, fd, kind);
};

const discover = (parent: Folder, name: string, type?: EventType) => {
  const found = refresh(parent, name, type)?.found;

  if (found) {
    left.push(["scan", found, "all"]);
  }
};

const removedNamesake = (folder: Folder, isRootRename: boolean) => {
  const path = folders.below(folder.path, folder.ownName);

  if (isRootRename) {
    reports.say("rename", path);
  } else {
    reports.sayEarly(path);
  }

  if (folder.folders.has(folder.ownName)) {
    discover(folder, folder.ownName, "rename");
  }
};

const visit = (folder: Folder, entry: fs.Dirent, saying?: Saying) => {
  const isNewFolder = entry.isDirectory() && !folder.folders.has(entry.name);
  const path = folders.below(folder.path, entry.name);

  reports.visit(path, isNewFolder, saying);

  if (isNewFolder) {
    discover(folder, entry.name);
  }
};

const checkNamesake = (
  folder: Folder,
  entries: fs.Dirent[],
  isRootRename: boolean
) => {
  const hadNamesake = folder.hasNamesake;

  folder.hasNamesake = entries.some(({ name }) => name === folder.ownName);

  if (isBun && hadNamesake && !folder.hasNamesake) {
    removedNamesake(folder, isRootRename);
  }
};

const scan = (folder: Folder, saying?: Saying, isRootRename = false) => {
  const entries = folders.within(folder, (at) =>
    folders.unlessSkipped(() =>
      fs.readdirSync(folders.inFd(at), { withFileTypes: true })
    )
  );

  if (entries === null) {
    return false;
  }

  checkNamesake(folder, entries, isRootRename);

  for (const entry of entries) {
    visit(folder, entry, saying);
  }

  return true;
};

const includeKnown = (folder: Folder, names: Notes, whole: EventType) => {
  for (const name of folder.folders.keys()) {
    if (whole === "rename" || !names.has(name)) {
      names.set(name, whole);
    }
  }
};

const excludeNew = (folder: Folder, names: Notes, followed: Set<Child>) => {
  for (const [name, each] of folder.folders) {
    if (!followed.has(each)) {
      names.delete(name);
    }
  }
};

const recheckWhole = (folder: Folder, names: Notes, saying?: Saying) => {
  const whole = names.get(null);

  if (whole !== undefined) {
    names.delete(null);

    includeKnown(folder, names, whole);

    const followed = new Set(folder.folders.values());

    if (!scan(folder, saying)) {
      note(folder, null, whole, saying);
    }

    excludeNew(folder, names, followed);
  }
};

const revisit = (folder: Folder, names: Notes, saying?: Saying) => {
  recheckWhole(folder, names, saying);

  for (const [name, type] of names) {
    if (name !== null) {
      discover(folder, name, type);
    }
  }
};

const recheckChildren = (folder: Folder) => {
  for (const each of folder.folders.values()) {
    if (each.notedBelow > 0) {
      left.push(["recheck", each]);
    }
  }
};

const recheck = (folder: Folder) => {
  if (folder.notedBelow === 0) {
    return;
  }

  const pending = unnote(folder);

  if (pending) {
    revisit(folder, pending.names, pending.saying);
  }

  recheckChildren(folder);
};

const runTask = ([task, folder, saying]: (typeof left)[number]) => {
  if (task === "recheck") {
    recheck(folder);
  } else if (!scan(folder, saying)) {
    note(folder, null, "rename", saying);
  }
};

const drain = () => {
  for (let pending = left.pop(); pending !== undefined; pending = left.pop()) {
    const [, folder] = pending;

    if (folder.isClosed === true) {
      continue;
    }

    runTask(pending);
  }
};

const namesake = (folder: Folder, type: EventType) => {
  const had = folder.hasNamesake;

  folders.resetRefused();

  const isRootRename = folder === folders.top && type === "rename";

  if (!scan(folder, "folders", isRootRename)) {
    return reports.unreadable(folder, type, had);
  }

  return folder.hasNamesake ? "entry" : reports.absent(isRootRename, had);
};

const kindOf = (folder: Folder, name: string, type: EventType) => {
  if (name === ".") {
    return "itself";
  }

  if (!isBun || name !== folder.ownName) {
    return "entry";
  }

  return namesake(folder, type);
};

const schedule = (result: ReturnType<typeof refresh>) => {
  if (!result) {
    return;
  }

  if (result.found) {
    left.push(["scan", result.found, "all"]);
  }

  if (result.kept) {
    left.push(["recheck", result.kept]);
  }
};

const entryChanged = (
  folder: Folder,
  kind: "entry" | "gone",
  name: string,
  type: EventType
) => {
  const path = folders.below(folder.path, name);
  const wasSaid = reports.reported(folder, kind, type, path);
  const result = refresh(folder, name, type);

  if (kind === "entry") {
    reports.entry(type, path, wasSaid, result === null ? null : result.kept);
  }

  schedule(result);

  if (reports.isRootName(folder, name)) {
    left.push(["recheck", folders.top]);
  }
};

const retryTop = () => {
  if (
    folders.top.isUnreached &&
    folders.within(folders.top, () => true) === true
  ) {
    folders.top.isUnreached = false;

    left.push(["recheck", folders.top]);
  }
};

const route = (folder: Folder, type: EventType, name: string) => {
  const kind = kindOf(folder, name, type);

  if (kind === "entry" || kind === "gone") {
    entryChanged(folder, kind, name, type);
  } else if (folder === folders.top) {
    rootChanged(type, kind);
  }
};

const rootChanged = (
  type: EventType,
  kind: Exclude<ReturnType<typeof kindOf>, "entry" | "gone">
) => {
  if (kind === "itself" || kind === "unseen") {
    folders.checkTop(type);

    if (kind === "unseen") {
      reports.say(type, folders.top.ownName);
    }

    left.push(["recheck", folders.top]);
  } else {
    folders.checkTop(type, kind === "noted");
  }
};

const changed = (folder: Folder, type: EventType, name: string | null) => {
  if (folder.isClosed === true) {
    return;
  }

  retryTop();

  if (name === null) {
    left.push(["scan", folder, "folders"]);
  } else {
    route(folder, type, name);
  }

  drain();
};

type Pending = (typeof later)[number];

const updatePresence = (
  parent: Folder,
  name: string,
  before?: Child,
  after?: Child
) => {
  if (name === parent.ownName && (before || after)) {
    parent.hasNamesake = after !== undefined;
  }
};

const retryReport = ([parent, name, reason]: Pending, replaced: boolean) => {
  if (reason === "detached" || (reason === "rename" && replaced)) {
    reports.sayEarly(folders.below(parent.path, name));
  }
};

const skipRetry = ([parent, name, reason]: Pending) =>
  parent.isClosed === true ||
  (reason === "detached" && !needsRecheck(parent, name));

const retryOne = (pending: Pending) => {
  const [parent, name] = pending;

  if (skipRetry(pending)) {
    return;
  }

  const before = parent.folders.get(name);

  discover(parent, name, before ? "change" : "rename");

  const after = parent.folders.get(name);

  updatePresence(parent, name, before, after);

  retryReport(pending, before !== after);
};

const retry = () => {
  if (later.length === 0) {
    return;
  }

  const each = later.splice(0);

  setTimeout(() => {
    for (const pending of each) {
      retryOne(pending);
    }

    later.length = 0;

    drain();

    retry();
  }, afterRepeats);
};

try {
  folders.start(watch);

  left.push(["scan", folders.top, "all"]);

  drain();

  later.length = 0;
} catch (error) {
  folders.end(String(error));
}

reports.ready();
