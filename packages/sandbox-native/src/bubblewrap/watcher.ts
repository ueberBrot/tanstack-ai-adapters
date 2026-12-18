export const keptOpen = 32;

export const watcher = String.raw`
const fs = require("node:fs");
const { basename } = require("node:path");
const root = process.argv[1];
const keptOpen = Number(process.argv[2]);
const { O_DIRECTORY, O_NOFOLLOW, O_RDONLY } = fs.constants;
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
const says = new Map();
const unsaid = new Map();
const left = [];
const note = (folder, name, type = "rename", saying) => {
  let names = noted.get(folder);
  if (names === undefined) {
    names = new Map();
    noted.set(folder, names);
    for (let at = folder; at !== undefined; at = at.parent) at.notedBelow += 1;
  }
  const isKnown = name !== null && folder.folders.has(name);
  const isWhole =
    !isKnown &&
    (name === null || names.has(null) || (!names.has(name) && names.size >= mostNoted));
  if (isWhole && !names.has(null)) {
    for (const each of names.keys()) {
      if (!folder.folders.has(each)) names.delete(each);
    }
    names.set(null, "rename");
  }
  const key = isWhole ? null : name;
  if (names.get(key) !== "rename") names.set(key, type);
  if (saying === "all" || (saying === "folders" && says.get(folder) !== "all")) {
    says.set(folder, saying);
  }
};
const defer = (folder, type) => {
  note(folder, folder.ownName, type);
  if (unsaid.get(folder) !== "rename") unsaid.set(folder, type);
};
const unnote = (folder) => {
  const names = noted.get(folder);
  if (names === undefined) return;
  noted.delete(folder);
  says.delete(folder);
  unsaid.delete(folder);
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
const refresh = (parent, name, type) => {
  const opened = within(parent, (at) => {
    isRefused = false;
    const fd = unlessSkipped(() => openFolder(inFd(at, name)));
    return { fd, isRefused: fd === undefined && isRefused };
  });
  if (opened === undefined || opened.isRefused) return note(parent, name, type);
  const { fd } = opened;
  const identity = fd === undefined ? undefined : identityAt(fd);
  const known = parent.folders.get(name);
  const kind = noted.get(parent)?.get(name) === "rename" ? "rename" : type;
  if (known === undefined && fd === undefined) return;
  if (known && identity && isSame(known.identity, identity, kind)) {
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
const scan = (folder, saying) => {
  const entries = within(folder, (at) =>
    unlessSkipped(() => fs.readdirSync(inFd(at), { withFileTypes: true }))
  );
  if (entries === undefined) return false;
  const hadNamesake = folder.hasNamesake;
  folder.hasNamesake = entries.some(({ name }) => name === folder.ownName);
  if (isBun && hadNamesake && !folder.hasNamesake) {
    say("rename", below(folder.path, folder.ownName));
  }
  for (const entry of entries) {
    const isNewFolder = entry.isDirectory() && !folder.folders.has(entry.name);
    if (saying === "all" || (saying === "folders" && isNewFolder)) {
      say("rename", below(folder.path, entry.name));
    }
    const found = isNewFolder && refresh(folder, entry.name)?.found;
    if (found) left.push(["scan", found, "all"]);
  }
  return true;
};
const recheck = (folder) => {
  if (folder.notedBelow === 0) return;
  const saying = says.get(folder);
  const own = unsaid.get(folder);
  const names = unnote(folder) ?? new Map();
  if (own !== undefined) {
    const isOwn = hasOwnEntry(folder);
    if (isOwn === true) say(own, below(folder.path, folder.ownName));
    if (isOwn === undefined) defer(folder, own);
  }
  if (names.has(null)) {
    names.delete(null);
    for (const name of folder.folders.keys()) {
      if (!names.has(name)) names.set(name, "change");
    }
    if (!scan(folder, saying)) note(folder, null, "rename", saying);
  }
  for (const [name, type] of names) {
    const found = refresh(folder, name, type)?.found;
    if (found) left.push(["scan", found, "all"]);
  }
  for (const each of folder.folders.values()) {
    if (each.notedBelow > 0) left.push(["recheck", each]);
  }
};
const drain = () => {
  while (left.length > 0) {
    const [task, folder, saying] = left.pop();
    if (folder.isClosed) continue;
    if (task === "recheck") recheck(folder);
    else if (!scan(folder, saying)) note(folder, null, "rename", saying);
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
  if (scan(folder, "folders")) {
    if (folder.hasNamesake) return "entry";
    return hadNamesake ? "gone" : "itself";
  }
  const isOwn = hadNamesake || (isRefused && hasOwnEntry(folder));
  if (isOwn === undefined) {
    defer(folder, type);
    return "itself";
  }
  note(folder, name, type);
  if (!isOwn) return "itself";
  folder.hasNamesake = true;
  say(type, below(folder.path, name));
  return "noted";
};
const changed = (folder, type, name) => {
  if (folder.isClosed) return;
  if (top.isUnreached && within(top, () => true)) {
    top.isUnreached = false;
    left.push(["recheck", top]);
  }
  const kind = kindOf(folder, name, type);
  if (kind === "unnamed") {
    left.push(["scan", folder, "folders"]);
  } else if (kind === "itself") {
    if (folder !== top) return drain();
    checkTop(type);
    left.push(["recheck", top]);
  } else if (kind === "entry" || kind === "gone") {
    if (kind === "entry") say(type, below(folder.path, name));
    const { found, kept } = refresh(folder, name, type) ?? {};
    if (found) left.push(["scan", found, "all"]);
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
  left.push(["scan", top, "all"]);
  drain();
} catch (error) {
  end(error);
}
isReady = true;
say();
`;
