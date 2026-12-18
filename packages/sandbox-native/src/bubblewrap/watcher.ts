export const keptOpen = 32;

export const watcher = String.raw`
const fs = require("node:fs");
const { basename } = require("node:path");
const root = process.argv[1];
const keptOpen = Number(process.argv[2]);
const { O_DIRECTORY, O_NOFOLLOW, O_RDONLY } = fs.constants;
const gone = ["ELOOP", "ENOENT", "ENOTDIR"];
const skipped = [...gone, "EACCES", "ENAMETOOLONG"];
const isBun = process.versions.bun !== undefined;
let isReady = false;
const say = (...line) => {
  if (isReady) fs.writeSync(1, JSON.stringify(line) + "\n");
};
const end = (error) => {
  fs.writeSync(2, String(error));
  process.exit(1);
};
const skip = (error) => {
  if (!skipped.includes(error.code)) end(error);
};
const unlessSkipped = (act) => {
  try {
    return act();
  } catch (error) {
    skip(error);
  }
};
const unlessGone = (act) => {
  try {
    return act();
  } catch (error) {
    if (gone.includes(error.code)) end("the folder is gone");
    skip(error);
  }
};
const identityOf = ({ birthtimeNs, dev, ino }) => ({
  isProof: birthtimeNs !== 0n,
  key: [dev, ino, birthtimeNs].join(),
});
const identityAt = (fd) => identityOf(fs.fstatSync(fd, { bigint: true }));
const isSame = (known, now, type) =>
  known.key === now.key && (now.isProof || type === "change");
const openFolder = (at) => fs.openSync(at, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
const inFd = (fd, name = ".") => "/proc/self/fd/" + fd + "/" + name;
const below = (path, name) => (path === "" ? name : path + "/" + name);
const top = { folders: new Map(), hasNamesake: false, ownName: basename(root), path: "" };
const open = new Map();
const skippedIn = new Set();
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
const checkTop = (type) => {
  const now = unlessGone(() => fs.statSync(root, { bigint: true }));
  if (now && !isSame(top.identity, identityOf(now), type)) end("the folder is gone");
};
const openTop = () => {
  const fd = unlessGone(() => openFolder(root));
  if (fd === undefined || identityAt(fd).key === top.identity.key) return fd;
  end("the folder is gone");
};
const reach = (folder) => {
  const chain = [];
  let at = folder;
  while (at !== top && !open.has(at)) {
    chain.push(at);
    at = at.parent;
  }
  let fd = at === top ? openTop() : touch(at);
  if (fd === undefined) return;
  for (const step of chain.reverse()) {
    const from = fd;
    fd = unlessSkipped(() => openFolder(inFd(from, step.name)));
    if (step.parent === top) fs.closeSync(from);
    if (fd === undefined) return;
    if (identityAt(fd).key !== step.identity.key) {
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
    skippedIn.delete(next);
    for (const below of next.folders.values()) left.push(below);
  }
};
const watch = (folder, fd) => {
  folder.watcher = fs.watch(inFd(fd), (type, name) => changed(folder, type, name));
  folder.watcher.on("error", end);
  return folder.watcher;
};
const refresh = (parent, name, type) => {
  const opened = within(parent, (at) => ({
    fd: unlessSkipped(() => openFolder(inFd(at, name))),
  }));
  if (opened === undefined) {
    skippedIn.add(parent);
    return;
  }
  const { fd } = opened;
  const identity = fd === undefined ? undefined : identityAt(fd);
  const known = parent.folders.get(name);
  if (known === undefined && fd === undefined) return;
  if (known && identity && isSame(known.identity, identity, type)) {
    fs.closeSync(fd);
    recheck(known);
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
const recheck = (folder) => {
  if (!skippedIn.delete(folder) || folder.isClosed) return;
  const names = within(folder, (at) => unlessSkipped(() => fs.readdirSync(inFd(at))));
  if (names === undefined) {
    skippedIn.add(folder);
    return;
  }
  for (const name of new Set([...folder.folders.keys(), ...names])) {
    const found = refresh(folder, name, "rename");
    if (found) scan(found, true);
  }
};
const isItself = (folder, name) => {
  if (name === ".") return true;
  if (!isBun || name !== folder.ownName) return false;
  const hadNamesake = folder.hasNamesake;
  scan(folder, false);
  return !hadNamesake && !folder.hasNamesake;
};
const changed = (folder, type, name) => {
  if (folder.isClosed) return;
  if (name === null) return scan(folder, false);
  if (isItself(folder, name)) {
    if (folder !== top) return;
    checkTop(type);
    const skipped = [...skippedIn].sort((a, b) => a.path.length - b.path.length);
    for (const each of skipped) recheck(each);
    return;
  }
  say(type, below(folder.path, name));
  const found = refresh(folder, name, type);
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
