import * as fs from "node:fs";

import { folders } from "./folders.ts";
import type { Child, EventType, Folder } from "./folders.ts";
import { forgetRetries, lookLater, retryLater, runRetries } from "./looks.ts";
import type { Look, Retry } from "./looks.ts";
import { needsRecheck, note, resolveNote, unnote } from "./notes.ts";
import type { Notes, Saying } from "./notes.ts";
import { reports } from "./reports.ts";
import { excludeNew, includeKnown } from "./whole.ts";

const isBun = process.versions["bun"] !== undefined;
const left: (["scan", Folder, Saying] | ["recheck", Folder])[] = [];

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

const watch = (folder: Folder, fd: number) => {
  folder.watcher = fs.watch(folders.inFd(fd), (type, name) => {
    if (isBun && name !== null && folder.isClosed !== true) {
      const was = folders.lookAt(folder, name);

      changed(folder, type, name);

      lookLater({ folder, name, was }, lookAgain);
    } else {
      changed(folder, type, name);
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
      retryLater([parent, name, "detached"]);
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
    retryLater([parent, name, "locked"]);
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

const findNamesake = (folder: Folder, type: EventType) => {
  const { ownName } = folder;
  const result = refresh(folder, ownName, type);

  if (result?.found) {
    reports.sayEarly(
      folders.below(folder.path, ownName),
      folders.lookAt(folder, ownName)
    );
  }

  schedule(result);
};

const removedNamesake = (folder: Folder, isRename: boolean) => {
  const path = folders.below(folder.path, folder.ownName);

  if (isRename) {
    reports.renamed(path, folders.missing);
  } else {
    reports.sayEarly(path, folders.missing);
  }

  if (folder.folders.has(folder.ownName)) {
    findNamesake(folder, "rename");
  }
};

const visit = (folder: Folder, entry: fs.Dirent, saying?: Saying) => {
  const isNewFolder = entry.isDirectory() && !folder.folders.has(entry.name);

  reports.visit(folder, entry.name, isNewFolder, saying);

  if (isNewFolder) {
    discover(folder, entry.name);
  }
};

const checkNamesake = (
  folder: Folder,
  entries: fs.Dirent[],
  isRename: boolean
) => {
  const hadNamesake = folder.hasNamesake;

  folder.hasNamesake = entries.some(({ name }) => name === folder.ownName);

  if (isBun && hadNamesake && !folder.hasNamesake) {
    removedNamesake(folder, isRename);
  }
};

const scan = (folder: Folder, saying?: Saying, isRename = false) => {
  const entries = folders.within(folder, (at) =>
    folders.unlessSkipped(() =>
      fs.readdirSync(folders.inFd(at), { withFileTypes: true })
    )
  );

  if (entries === null) {
    return false;
  }

  checkNamesake(folder, entries, isRename);

  for (const entry of entries) {
    visit(folder, entry, saying);
  }

  return true;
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

  if (!scan(folder, "folders", type === "rename")) {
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

const entryChanged = (folder: Folder, name: string, type: EventType) => {
  const path = folders.below(folder.path, name);
  const now = folders.lookAt(folder, name);
  const result = refresh(folder, name, type);

  if (type === "rename") {
    reports.renamed(path, now, Boolean(result?.found));
  } else {
    reports.modified(path, now);
  }

  schedule(result);
};

const namesakeGone = (folder: Folder, type: EventType) => {
  if (folder === folders.top) {
    folders.checkTop(type, true);
  }

  findNamesake(folder, type);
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
    if (kind === "gone") {
      namesakeGone(folder, type);
    } else {
      entryChanged(folder, name, type);
    }

    if (reports.isRootName(folder, name)) {
      left.push(["recheck", folders.top]);
    }
  } else if (folder === folders.top) {
    rootChanged(type, kind);
  }
};

const rootChanged = (
  type: EventType,
  kind: Exclude<ReturnType<typeof kindOf>, "entry" | "gone">
) => {
  if (kind === "itself" || kind === "unseen") {
    folders.checkTop(type, reports.isAwaited(folders.top.ownName));

    if (kind === "unseen") {
      reports.renamed(folders.top.ownName, folders.missing);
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

const lookAgain = ({ folder, name, was }: Look, path: string) => {
  if (folder.isClosed === true) {
    return;
  }

  const now = folders.lookAt(folder, name);
  const before = folder.folders.get(name);
  const isNoted = needsRecheck(folder, name);

  if (isNoted && !reports.isChanged(was, now)) {
    return;
  }

  discover(folder, name, before ? "change" : "rename");

  if (now && name === folder.ownName) {
    folder.hasNamesake = now !== folders.missing;
  }

  const after = folder.folders.get(name);

  if (before !== after && !isNoted) {
    reports.sayEarly(path, now);
  } else if (was && now) {
    reports.again(path, was, now, after !== undefined && before === after);
  }

  drain();

  retry();
};

const retryOne = ([parent, name, reason]: Retry) => {
  discover(parent, name, parent.folders.has(name) ? "change" : "rename");

  if (reason === "detached") {
    reports.sayEarly(
      folders.below(parent.path, name),
      folders.lookAt(parent, name)
    );
  }
};

const retry = () => {
  runRetries(retryOne, () => {
    drain();

    retry();
  });
};

try {
  folders.start(watch);

  left.push(["scan", folders.top, "all"]);

  drain();

  forgetRetries();
} catch (error) {
  folders.end(String(error));
}

reports.ready();
