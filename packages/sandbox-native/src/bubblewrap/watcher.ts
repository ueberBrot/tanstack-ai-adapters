export const keptOpen = 32;

export const watcher = String.raw`
const fs = require("node:fs");
const { basename } = require("node:path");
const root = process.argv[1];
const keptOpen = Number(process.argv[2]);
const { O_DIRECTORY, O_NOFOLLOW, O_RDONLY, X_OK } = fs.constants;
const mostNoted = 256;
const gone = ["ELOOP", "ENOENT", "ENOTDIR"];
const skipped = [...gone, "EACCES", "ENAMETOOLONG"];
const isBun = process.versions.bun !== undefined;
let isReady = false;
let isRefused = false;
const say = (...line) => {
  if (isReady) fs.writeSync(1, JSON.stringify(line) + "\n");
};
const end = (error) => {
  fs.writeSync(2, String(error));
  process.exit(1);
};
if (!Number.isInteger(keptOpen) || keptOpen < 1) {
  end("the descriptor limit " + process.argv[2] + " is not a whole number of at least 1");
}
const skip = (error) => {
  if (!skipped.includes(error.code)) end(error);
  if (error.code === "EACCES") isRefused = true;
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
const top = {
  folders: new Map(),
  hasNamesake: false,
  isUnreached: false,
  notedBelow: 0,
  ownName: basename(root),
  path: "",
};
const open = new Map();
const noted = new Map();
const unread = new Set();
const left = [];
const note = (folder, name, type = "rename", isUnread = false) => {
  let names = noted.get(folder);
  if (names === undefined) {
    names = new Map();
    noted.set(folder, names);
    for (let at = folder; at !== undefined; at = at.parent) at.notedBelow += 1;
  }
  const isWhole =
    name === null || names.has(null) || (!names.has(name) && names.size >= mostNoted);
  if (isWhole && !names.has(null)) {
    const kind = [...names.values()].includes("rename") ? "rename" : type;
    names.clear();
    names.set(null, kind);
  }
  const key = isWhole ? null : name;
  if (names.get(key) !== "rename") names.set(key, type);
  if (isUnread) unread.add(folder);
};
const unnote = (folder) => {
  const names = noted.get(folder);
  if (names === undefined) return;
  noted.delete(folder);
  unread.delete(folder);
  for (let at = folder; at !== undefined; at = at.parent) at.notedBelow -= 1;
  return names;
};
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
  if (fd === undefined) {
    top.isUnreached = true;
    return;
  }
  if (identityAt(fd).key !== top.identity.key) end("the folder is gone");
  if (top.isUnreached) {
    top.isUnreached = false;
    left.push(["recheck", top]);
  }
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
  const closing = [folder];
  while (closing.length > 0) {
    const next = closing.pop();
    next.isClosed = true;
    next.watcher.close();
    forget(next);
    unnote(next);
    for (const below of next.folders.values()) closing.push(below);
  }
};
const watch = (folder, fd) => {
  folder.watcher = fs.watch(inFd(fd), (type, name) => changed(folder, type, name));
  folder.watcher.on("error", end);
  return folder.watcher;
};
const isBarred = (fd) => {
  try {
    fs.accessSync(inFd(fd), X_OK);
    return false;
  } catch (error) {
    skip(error);
    return error.code === "EACCES";
  }
};
const refresh = (parent, name, type) => {
  const opened = within(parent, (at) => {
    const fd = unlessSkipped(() => openFolder(inFd(at, name)));
    return { fd, isBarred: fd === undefined && isBarred(at) };
  });
  if (opened === undefined || opened.isBarred) return note(parent, name, type);
  const { fd } = opened;
  const identity = fd === undefined ? undefined : identityAt(fd);
  const known = parent.folders.get(name);
  if (known === undefined && fd === undefined) return;
  if (known && identity && isSame(known.identity, identity, type)) {
    fs.closeSync(fd);
    return { kept: known };
  }
  if (known) unfollow(known);
  parent.folders.delete(name);
  if (fd === undefined) return;
  const folder = {
    folders: new Map(),
    hasNamesake: false,
    identity,
    notedBelow: 0,
    name,
    ownName: name,
    parent,
    path: below(parent.path, name),
  };
  keep(folder, fd);
  if (!unlessSkipped(() => watch(folder, fd))) {
    forget(folder);
    top.isUnreached = true;
    return note(parent, name, type);
  }
  parent.folders.set(name, folder);
  return { found: folder };
};
const scan = (folder, isNew) => {
  const entries = within(folder, (at) =>
    unlessSkipped(() => fs.readdirSync(inFd(at), { withFileTypes: true }))
  );
  if (entries === undefined) return false;
  folder.hasNamesake = entries.some(({ name }) => name === folder.ownName);
  for (const entry of entries) {
    const isNewFolder = entry.isDirectory() && !folder.folders.has(entry.name);
    if (isNew || isNewFolder) say("rename", below(folder.path, entry.name));
    const found = isNewFolder && refresh(folder, entry.name)?.found;
    if (found) left.push(["scan", found, true]);
  }
  return true;
};
const recheck = (folder) => {
  if (folder.notedBelow === 0) return;
  const isUnread = unread.has(folder);
  const names = unnote(folder) ?? new Map();
  const whole = names.get(null);
  if (whole !== undefined) {
    names.delete(null);
    for (const name of folder.folders.keys()) names.set(name, whole);
    if (!scan(folder, isUnread)) note(folder, null, whole, isUnread);
  }
  for (const [name, type] of names) {
    const found = refresh(folder, name, type)?.found;
    if (found) left.push(["scan", found, true]);
  }
  for (const each of folder.folders.values()) {
    if (each.notedBelow > 0) left.push(["recheck", each]);
  }
};
const drain = () => {
  while (left.length > 0) {
    const [task, folder, isNew] = left.pop();
    if (folder.isClosed) continue;
    if (task === "recheck") recheck(folder);
    else if (!scan(folder, isNew)) note(folder, null, "rename", true);
  }
};
const hasOwnEntry = (folder) => {
  try {
    if (folder === top) {
      fs.lstatSync(below(root, top.ownName));
      return true;
    }
    const path = below(folder.name, folder.ownName);
    return within(folder.parent, (at) => fs.lstatSync(inFd(at, path)) !== undefined);
  } catch (error) {
    if (gone.includes(error.code)) return false;
    skip(error);
  }
};
const kindOf = (folder, name, type) => {
  if (name === null) return "unnamed";
  if (name === ".") return "itself";
  if (!isBun || name !== folder.ownName) return "entry";
  const hadNamesake = folder.hasNamesake;
  isRefused = false;
  if (scan(folder, false)) {
    return hadNamesake || folder.hasNamesake ? "entry" : "itself";
  }
  if (hadNamesake || (isRefused && hasOwnEntry(folder) !== false)) {
    say(type, below(folder.path, name));
  }
  note(folder, name, type);
  return hadNamesake ? "noted" : "itself";
};
const changed = (folder, type, name) => {
  if (folder.isClosed) return;
  if (top.isUnreached) within(top, () => undefined);
  const kind = kindOf(folder, name, type);
  if (kind === "unnamed") {
    left.push(["scan", folder, false]);
  } else if (kind === "itself") {
    if (folder !== top) return drain();
    checkTop(type);
    left.push(["recheck", top]);
  } else if (kind === "entry") {
    say(type, below(folder.path, name));
    const { found, kept } = refresh(folder, name, type) ?? {};
    if (found) left.push(["scan", found, true]);
    if (kept) left.push(["recheck", kept]);
    if (folder === top && name === top.ownName) left.push(["recheck", top]);
  }
  drain();
};
try {
  const fd = openFolder(root);
  top.identity = identityAt(fd);
  watch(top, fd);
  fs.closeSync(fd);
  left.push(["scan", top, true]);
  drain();
} catch (error) {
  end(error);
}
isReady = true;
say();
`;
