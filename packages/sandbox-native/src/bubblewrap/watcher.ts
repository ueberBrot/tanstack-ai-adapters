export const watcher = String.raw`
const fs = require("node:fs");
const { basename } = require("node:path");
const root = process.argv[1];
const { O_DIRECTORY, O_NOFOLLOW, O_RDONLY } = fs.constants;
const skipped = ["EACCES", "ELOOP", "ENAMETOOLONG", "ENOENT", "ENOTDIR"];
const keptOpen = 32;
let isReady = false;
const say = (...line) => {
  if (isReady) fs.writeSync(1, JSON.stringify(line) + "\n");
};
const end = (error) => {
  fs.writeSync(2, String(error));
  process.exit(1);
};
const unlessSkipped = (act) => {
  try {
    return act();
  } catch (error) {
    if (!skipped.includes(error.code)) end(error);
  }
};
const identityOf = (stats) => [stats.dev, stats.ino, stats.birthtimeNs].join();
const identityAt = (fd) => identityOf(fs.fstatSync(fd, { bigint: true }));
const openFolder = (at) => fs.openSync(at, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
const inFd = (fd, name = ".") => "/proc/self/fd/" + fd + "/" + name;
const below = (path, name) => (path === "" ? name : path + "/" + name);
const top = { folders: new Map(), hasNamesake: false, ownName: basename(root), path: "" };
const open = new Map();
const forget = (folder) => {
  const fd = open.get(folder);
  if (fd === undefined) return;
  open.delete(folder);
  fs.closeSync(fd);
};
const keep = (folder, fd) => {
  open.set(folder, fd);
  if (open.size > keptOpen) forget(open.keys().next().value);
};
const touch = (folder) => {
  const fd = open.get(folder);
  open.delete(folder);
  open.set(folder, fd);
  return fd;
};
const isGone = () => {
  const now = unlessSkipped(() => fs.statSync(root, { bigint: true }));
  return !now || now.birthtimeNs === 0n || identityOf(now) !== top.identity;
};
const openTop = () => {
  const fd = unlessSkipped(() => openFolder(root));
  if (fd === undefined || identityAt(fd) !== top.identity) end("the folder is gone");
  return fd;
};
const reach = (folder) => {
  const chain = [];
  let at = folder;
  while (at !== top && !open.has(at)) {
    chain.push(at);
    at = at.parent;
  }
  let fd = at === top ? openTop() : touch(at);
  for (const step of chain.reverse()) {
    const from = fd;
    fd = unlessSkipped(() => openFolder(inFd(from, step.name)));
    if (step.parent === top) fs.closeSync(from);
    if (fd === undefined) return;
    if (identityAt(fd) !== step.identity) {
      fs.closeSync(fd);
      return;
    }
    keep(step, fd);
  }
  return fd;
};
const within = (folder, act) => {
  const fd = reach(folder);
  if (fd === undefined) return;
  try {
    return act(fd);
  } finally {
    if (folder === top) fs.closeSync(fd);
  }
};
const unfollow = (folder) => {
  const left = [folder];
  while (left.length > 0) {
    const next = left.pop();
    next.isClosed = true;
    next.watcher.close();
    forget(next);
    for (const below of next.folders.values()) left.push(below);
  }
};
const watch = (folder, fd) => {
  folder.watcher = fs.watch(inFd(fd), (type, name) => changed(folder, type, name));
  folder.watcher.on("error", end);
  return folder.watcher;
};
const refresh = (parent, name) => {
  const fd = within(parent, (at) => unlessSkipped(() => openFolder(inFd(at, name))));
  const identity = fd === undefined ? undefined : identityAt(fd);
  const known = parent.folders.get(name);
  if (known?.identity === identity) {
    if (fd !== undefined) fs.closeSync(fd);
    return;
  }
  if (known) unfollow(known);
  parent.folders.delete(name);
  if (fd === undefined) return;
  const folder = {
    folders: new Map(),
    hasNamesake: false,
    identity,
    name,
    ownName: name,
    parent,
    path: below(parent.path, name),
  };
  keep(folder, fd);
  if (!unlessSkipped(() => watch(folder, fd))) return forget(folder);
  parent.folders.set(name, folder);
  return folder;
};
const scan = (start, reportsAll) => {
  const left = [[start, reportsAll]];
  while (left.length > 0) {
    const [folder, isNew] = left.pop();
    if (folder.isClosed) continue;
    const entries =
      within(folder, (at) =>
        unlessSkipped(() => fs.readdirSync(inFd(at), { withFileTypes: true }))
      ) ?? [];
    folder.hasNamesake = entries.some(({ name }) => name === folder.ownName);
    for (const entry of entries) {
      const isNewFolder = entry.isDirectory() && !folder.folders.has(entry.name);
      if (isNew || isNewFolder) say("rename", below(folder.path, entry.name));
      const found = isNewFolder && refresh(folder, entry.name);
      if (found) left.push([found, true]);
    }
  }
};
const isItself = (folder, name) => {
  if (name === ".") return true;
  if (name !== folder.ownName) return false;
  const hadNamesake = folder.hasNamesake;
  scan(folder, false);
  return !hadNamesake && !folder.hasNamesake;
};
const changed = (folder, type, name) => {
  if (folder.isClosed) return;
  if (name === null) return scan(folder, false);
  if (isItself(folder, name)) {
    if (folder === top && isGone()) end("the folder is gone");
    return;
  }
  say(type, below(folder.path, name));
  const found = refresh(folder, name);
  if (found) scan(found, true);
};
try {
  const fd = openFolder(root);
  top.identity = identityAt(fd);
  watch(top, fd);
  fs.closeSync(fd);
  scan(top, true);
} catch (error) {
  end(error);
}
isReady = true;
say();
`;
