export const keptOpen = 32;

export const watcher = String.raw`
const fs = require("node:fs");
const { basename } = require("node:path");
const root = process.argv[1];
const keptOpen = Number(process.argv[2]);
const { O_DIRECTORY, O_NOFOLLOW, O_RDONLY } = fs.constants;
const mostNoted = 256;
const afterRepeats = 5;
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
  dev,
  ino,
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
const left = [];
const later = [];
const early = new Map();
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
    names.set(null, "change");
  }
  if (name === null && names.get(null) !== "rename") names.set(null, type);
  else if (!isWhole && names.get(name) !== "rename") names.set(name, type);
  if (saying === "all" || (saying === "folders" && says.get(folder) !== "all")) {
    says.set(folder, saying);
  }
};
const needsRecheck = (folder, name) => {
  const names = noted.get(folder);
  return names?.has(name) || names?.has(null);
};
const unnote = (folder) => {
  const names = noted.get(folder);
  if (names === undefined) return;
  noted.delete(folder);
  says.delete(folder);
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
const sayEarly = (path) => {
  say("rename", path);
  const timer = setTimeout(() => {
    if (early.get(path) === timer) early.delete(path);
  }, afterRepeats);
  early.set(path, timer);
};
const touch = (folder) => {
  const fd = open.get(folder);
  open.delete(folder);
  open.set(folder, fd);
  return fd;
};
const orElse = (act, otherwise) => {
  try {
    return act();
  } catch {
    return otherwise;
  }
};
const watches = () =>
  orElse(() =>
    fs.readdirSync("/proc/self/fd").flatMap((fd) =>
      orElse(() => fs.readlinkSync("/proc/self/fd/" + fd)) === "anon_inode:inotify"
        ? fs
            .readFileSync("/proc/self/fdinfo/" + fd, "latin1")
            .split("\n")
            .filter((line) => line.startsWith("inotify wd:"))
            .map((line) => line.split(" mask:")[0])
        : []
    )
  );
const isWatched = () => (top.watch === undefined ? undefined : watches()?.includes(top.watch));
const checkTop = (type, isMaybeEntry = false) => {
  const now = unlessGone(() => fs.statSync(root, { bigint: true }));
  if (now === undefined) {
    if (isWatched() === false) end("the folder is gone");
    return;
  }
  const identity = identityOf(now);
  if (isSame(top.identity, identity, type)) return;
  if (identity.key !== top.identity.key) end("the folder is gone");
  if (!(isWatched() ?? isMaybeEntry)) end("the folder is gone");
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
  folder.watcher = fs.watch(inFd(fd), (type, name) => {
    changed(folder, type, name);
    if (isBun && type === "rename" && name !== null && name !== "." && !needsRecheck(folder, name)) {
      later.push([folder, name, "rename"]);
    }
    retry();
  });
  folder.watcher.on("error", end);
  return folder.watcher;
};
const refresh = (parent, name, type) => {
  const opened = within(parent, (at) => {
    isRefused = false;
    const fd = unlessSkipped(() => openFolder(inFd(at, name)));
    const isLocked = fd === undefined && isRefused;
    const isNoted =
      isLocked &&
      [undefined, parent.folders.get(name)?.identity.key].includes(
        unlessSkipped(() => identityOf(fs.lstatSync(inFd(at, name), { bigint: true })).key)
      );
    return { fd, isLocked, isNoted };
  });
  if (opened === undefined || opened.isNoted) return note(parent, name, type);
  const { fd, isLocked } = opened;
  const identity = fd === undefined ? undefined : identityAt(fd);
  const known = parent.folders.get(name);
  const names = noted.get(parent);
  const kind = names?.get(name) === "rename" ? "rename" : type;
  if (fd !== undefined && names?.delete(name) && names.size === 0) unnote(parent);
  if (isBun && isLocked) later.push([parent, name, "locked"]);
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
    if (isBun && !isRefused) later.push([parent, name, "detached"]);
    top.isUnreached = true;
    return note(parent, name, kind);
  }
  parent.folders.set(name, folder);
  return { found: folder };
};
const scan = (folder, saying, isRootRename = false) => {
  const entries = within(folder, (at) =>
    unlessSkipped(() => fs.readdirSync(inFd(at), { withFileTypes: true }))
  );
  if (entries === undefined) return false;
  const hadNamesake = folder.hasNamesake;
  folder.hasNamesake = entries.some(({ name }) => name === folder.ownName);
  if (isBun && hadNamesake && !folder.hasNamesake) {
    const path = below(folder.path, folder.ownName);
    if (isRootRename) say("rename", path);
    else sayEarly(path);
    const found =
      folder.folders.has(folder.ownName) && refresh(folder, folder.ownName, "rename")?.found;
    if (found) left.push(["scan", found, "all"]);
  }
  for (const entry of entries) {
    const isNewFolder = entry.isDirectory() && !folder.folders.has(entry.name);
    const path = below(folder.path, entry.name);
    if (saying === "all") say("rename", path);
    else if (saying === "folders" && isNewFolder) sayEarly(path);
    const found = isNewFolder && refresh(folder, entry.name)?.found;
    if (found) left.push(["scan", found, "all"]);
  }
  return true;
};
const recheck = (folder) => {
  if (folder.notedBelow === 0) return;
  const saying = says.get(folder);
  const names = unnote(folder) ?? new Map();
  const whole = names.get(null);
  if (whole !== undefined) {
    names.delete(null);
    for (const name of folder.folders.keys()) {
      if (whole === "rename" || !names.has(name)) names.set(name, whole);
    }
    const followed = new Set(folder.folders.values());
    if (!scan(folder, saying)) note(folder, null, whole, saying);
    for (const [name, each] of folder.folders) {
      if (!followed.has(each)) names.delete(name);
    }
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
  const isRootRename = folder === top && type === "rename";
  if (scan(folder, "folders", isRootRename)) {
    if (folder.hasNamesake) return "entry";
    if (hadNamesake) return "gone";
    return isRootRename && !early.delete(top.ownName) ? "unseen" : "itself";
  }
  const isOwn = isRefused ? hasOwnEntry(folder) : false;
  note(folder, name, type);
  if (!hadNamesake && isOwn === false) return "itself";
  say(type, below(folder.path, name));
  if (type === "rename") folder.hasNamesake = isOwn ?? !hadNamesake;
  else if (isOwn === true) folder.hasNamesake = true;
  return hadNamesake || isOwn === true ? "noted" : "unshown";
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
  } else if (kind === "itself" || kind === "unseen") {
    if (folder !== top) return drain();
    checkTop(type);
    if (kind === "unseen") say(type, top.ownName);
    left.push(["recheck", top]);
  } else if (kind === "entry" || kind === "gone") {
    const path = below(folder.path, name);
    const wasSaid = kind === "entry" && type === "rename" && early.delete(path);
    if (kind === "gone" && folder === top) checkTop(type, true);
    const { found, kept } = refresh(folder, name, type) ?? {};
    if (kind === "entry" && !(wasSaid && kept)) say(type, path);
    if (found) left.push(["scan", found, "all"]);
    if (kept) left.push(["recheck", kept]);
    if (folder === top && name === top.ownName) left.push(["recheck", top]);
  } else if (folder === top) {
    checkTop(type, kind === "noted");
  }
  drain();
};
const retry = () => {
  if (later.length === 0) return;
  const each = later.splice(0);
  setTimeout(() => {
    for (const [parent, name, reason] of each) {
      if (parent.isClosed || (reason === "detached" && !needsRecheck(parent, name))) continue;
      const before = parent.folders.get(name);
      const found = refresh(parent, name, before ? "change" : "rename")?.found;
      if (found) left.push(["scan", found, "all"]);
      const after = parent.folders.get(name);
      if (name === parent.ownName && (before || after)) parent.hasNamesake = after !== undefined;
      if (reason === "detached" || (reason === "rename" && before !== after)) {
        sayEarly(below(parent.path, name));
      }
    }
    later.length = 0;
    drain();
    retry();
  }, afterRepeats);
};
try {
  const fd = openFolder(root);
  top.identity = identityAt(fd);
  watch(top, fd);
  const own = (watches() ?? []).filter((line) => line.includes(" ino:" + top.identity.ino.toString(16) + " "));
  if (own.length === 1) top.watch = own[0];
  fs.closeSync(fd);
  left.push(["scan", top, "all"]);
  drain();
  later.length = 0;
} catch (error) {
  end(error);
}
isReady = true;
say();
`;
