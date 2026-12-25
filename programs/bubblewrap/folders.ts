import * as fs from "node:fs";
import Path from "node:path";
import { exit } from "node:process";

export type EventType = "rename" | "change";

export interface Folder {
  readonly folders: Map<string, Child>;
  readonly ownName: string;
  readonly path: string;
  readonly identity: ReturnType<typeof inodeIdentity>;
  readonly parent?: Folder;
  hasNamesake: boolean;
  notedBelow: number;
  watcher?: fs.FSWatcher;
  isClosed?: boolean;
  isUntold?: boolean;
}

export type Entry = ReturnType<typeof entryIn>;

export interface Child extends Folder {
  readonly parent: Folder;
}

const root = process.argv[1] ?? "";
const keptOpen = Number(process.argv[2]);
const { O_DIRECTORY, O_NOFOLLOW, O_RDONLY } = fs.constants;
const missingRoot = "the folder is gone";
const gone = ["ELOOP", "ENOENT", "ENOTDIR"];
const skipped = new Set([...gone, "EACCES", "ENAMETOOLONG"]);
let isRefused = false;

const end = (error: Error | string): never => {
  fs.writeSync(2, String(error));

  exit(1);
};

if (!Number.isInteger(keptOpen) || keptOpen < 1) {
  end(
    `the descriptor limit ${
      process.argv[2]
    } is not a whole number of at least 1`
  );
}

const codeOf = (error: NodeJS.ErrnoException) => error.code ?? "";

const skip = (error: NodeJS.ErrnoException) => {
  if (!skipped.has(codeOf(error))) {
    end(String(error));
  }

  if (codeOf(error) === "EACCES") {
    isRefused = true;
  }
};

const unlessSkipped = <T>(act: () => T) => {
  try {
    return act();
  } catch (error) {
    if (!(error instanceof Error)) {
      return end(String(error));
    }

    skip(error);

    return null;
  }
};

const unlessGone = <T>(act: () => T) => {
  try {
    return act();
  } catch (error) {
    if (!(error instanceof Error)) {
      return end(String(error));
    }

    if (gone.includes(codeOf(error))) {
      end(missingRoot);
    }

    skip(error);

    return null;
  }
};

const inodeIdentity = ({ birthtimeNs, dev, ino }: fs.BigIntStats) => ({
  dev,
  ino,
  isProof: birthtimeNs !== 0n,
  key: [dev, ino, birthtimeNs].join(","),
});

const missing = { isProof: true, isSettled: true, key: "", version: "" };

const longestTick = 10;

const hasExactTimes = () => {
  const [major = 0, minor = 0] = fs
    .readFileSync("/proc/sys/kernel/osrelease", "utf-8")
    .split(".")
    .map(Number);

  return major > 6 || (major === 6 && minor >= 13);
};

let isExact: boolean | null = null;

const isTimeSettled = (ctimeNs: bigint) => {
  isExact ??= hasExactTimes();

  return isExact || Date.now() - Number(ctimeNs / 1_000_000n) > longestTick;
};

const entryIn = (stats: fs.BigIntStats) => {
  const { ctimeNs, gid, mode, size, uid } = stats;
  const { isProof, key } = inodeIdentity(stats);
  const isFolder = stats.isDirectory();
  const version = isFolder ? [mode, uid, gid] : [ctimeNs, size];

  return {
    isProof,
    key,
    isSettled: isFolder || isTimeSettled(ctimeNs),
    version: version.join(","),
  };
};

const identityAt = (fd: number) =>
  inodeIdentity(fs.fstatSync(fd, { bigint: true }));

const isSame = (
  known: Folder["identity"],
  now: Folder["identity"],
  type?: EventType
) => known.key === now.key && (now.isProof || type === "change");

const openFolder = (at: string) =>
  fs.openSync(at, O_RDONLY + O_DIRECTORY + O_NOFOLLOW);

const inFd = (fd: number, name = ".") => `/proc/self/fd/${fd}/${name}`;

const below = (path: string, name: string) =>
  path === "" ? name : `${path}/${name}`;

const longestPath = 4095;

const encoder = new TextEncoder();

const isTooLong = (path: string) => encoder.encode(path).length > longestPath;

let top: Folder & { isUnreached: boolean; watch?: string };
const open = new Map<Folder, number>();

const forget = (folder: Folder) => {
  const fd = open.get(folder);

  if (fd === undefined) {
    return;
  }

  open.delete(folder);

  fs.closeSync(fd);
};

const keep = (folder: Folder, fd: number) => {
  open.set(folder, fd);

  if (open.size > keptOpen) {
    const first = open.keys().next();

    if (first.done !== true) {
      forget(first.value);
    }
  }
};

const touch = (folder: Folder) => {
  const fd = open.get(folder);

  if (fd === undefined) {
    return null;
  }

  open.delete(folder);

  open.set(folder, fd);

  return fd;
};

const orElse = <T>(act: () => T) => {
  try {
    return act();
  } catch {
    return null;
  }
};

const watchesAt = (fd: string) =>
  orElse(() => fs.readlinkSync(`/proc/self/fd/${fd}`)) === "anon_inode:inotify"
    ? fs
        .readFileSync(`/proc/self/fdinfo/${fd}`, "latin1")
        .split("\n")
        .filter((line) => line.startsWith("inotify wd:"))
        .map((line) => line.split(" mask:")[0] ?? line)
    : [];

const watches = () =>
  orElse(() => fs.readdirSync("/proc/self/fd").flatMap(watchesAt));

const isWatched = () =>
  top.watch === undefined ? undefined : watches()?.includes(top.watch);

const stillWatched = (fallback: boolean) => isWatched() ?? fallback;

const checkIdentity = (
  now: fs.BigIntStats,
  type: EventType,
  isMaybeEntry: boolean
) => {
  const identity = inodeIdentity(now);

  if (isSame(top.identity, identity, type)) {
    return;
  }

  if (identity.key !== top.identity.key) {
    end(missingRoot);
  }

  if (!stillWatched(isMaybeEntry)) {
    end(missingRoot);
  }
};

const checkTop = (type: EventType, isMaybeEntry = false) => {
  const now = unlessGone(() => fs.statSync(root, { bigint: true }));

  if (now === null) {
    if (isWatched() === false) {
      end(missingRoot);
    }

    return;
  }

  checkIdentity(now, type, isMaybeEntry);
};

const openTop = () => {
  const fd = unlessGone(() => openFolder(root));

  if (fd === null) {
    top.isUnreached = true;

    return null;
  }

  if (identityAt(fd).key !== top.identity.key) {
    end(missingRoot);
  }

  return fd;
};

const openStep = (from: number, step: Folder) => {
  const fd = unlessSkipped(() => openFolder(inFd(from, step.ownName)));

  if (step.parent === top) {
    fs.closeSync(from);
  }

  if (fd === null) {
    return null;
  }

  if (identityAt(fd).key !== step.identity.key) {
    fs.closeSync(fd);

    return null;
  }

  keep(step, fd);

  return fd;
};

const startOf = (folder: Folder) => {
  let at = folder;

  while (at.parent !== undefined && !open.has(at)) {
    at = at.parent;
  }

  return at;
};

const chainTo = (folder: Folder, start: Folder) => {
  const chain = [];

  for (let at = folder; at !== start && at.parent; at = at.parent) {
    chain.push(at);
  }

  return chain.toReversed();
};

const openSteps = (from: number, steps: readonly Folder[]) => {
  let fd: number | null = from;

  for (const step of steps) {
    fd = openStep(fd, step);

    if (fd === null) {
      return null;
    }
  }

  return fd;
};

const reach = (folder: Folder) => {
  const start = startOf(folder);
  const fd = start === top ? openTop() : touch(start);

  return fd === null ? null : openSteps(fd, chainTo(folder, start));
};

const within = <T>(folder: Folder, act: (fd: number) => T) => {
  const fd = reach(folder);

  if (fd === null) {
    return null;
  }

  try {
    return act(fd);
  } finally {
    if (folder === top) {
      fs.closeSync(fd);
    }
  }
};

const lookupNamesake = (folder: Folder) => {
  if (folder.parent === undefined) {
    fs.lstatSync(below(root, top.ownName));

    return true;
  }

  const childPath = below(folder.ownName, folder.ownName);

  return within(
    folder.parent,
    (at) => fs.lstatSync(inFd(at, childPath)) !== undefined
  );
};

const hasOwnEntry = (folder: Folder) => {
  try {
    return lookupNamesake(folder);
  } catch (error) {
    if (!(error instanceof Error)) {
      return end(String(error));
    }

    if (gone.includes(codeOf(error))) {
      return false;
    }

    skip(error);

    return null;
  }
};

const start = (watch: (folder: Folder, fd: number) => fs.FSWatcher) => {
  const fd = openFolder(root);

  top = {
    folders: new Map(),
    hasNamesake: false,
    isUnreached: false,
    notedBelow: 0,
    ownName: Path.basename(root),
    path: "",
    identity: identityAt(fd),
  };

  watch(top, fd);

  const own = (watches() ?? []).filter((line) =>
    line.includes(` ino:${top.identity.ino.toString(16)} `)
  );

  const [line] = own;

  if (own.length === 1 && line !== undefined) {
    top.watch = line;
  }

  fs.closeSync(fd);
};

const lookAt = (folder: Folder, name: string) =>
  within(folder, (at) => {
    try {
      return entryIn(fs.lstatSync(inFd(at, name), { bigint: true }));
    } catch (error) {
      if (!(error instanceof Error)) {
        return end(String(error));
      }

      if (gone.includes(codeOf(error))) {
        return missing;
      }

      skip(error);

      return null;
    }
  });

const isReadable = (folder: Folder) =>
  within(folder, (at) => unlessSkipped(() => fs.readdirSync(inFd(at)))) !==
  null;

const resetRefused = () => {
  isRefused = false;
};

const unopened = { fd: null, isLocked: false, isNoted: false };

const openChild = (parent: Folder, name: string) =>
  isTooLong(below(parent.path, name)) ? unopened : openShort(parent, name);

const openShort = (parent: Folder, name: string) =>
  within(parent, (at) => {
    resetRefused();

    const fd = unlessSkipped(() => openFolder(inFd(at, name)));
    const isLocked = fd === null && isRefused;

    const isNoted =
      isLocked &&
      [null, parent.folders.get(name)?.identity.key].includes(
        unlessSkipped(
          () =>
            inodeIdentity(fs.lstatSync(inFd(at, name), { bigint: true })).key
        )
      );

    return { fd, isLocked, isNoted };
  });

export const folders = {
  get top() {
    return top;
  },
  get isRefused() {
    return isRefused;
  },
  resetRefused,
  end,
  below,
  isTooLong,
  forget,
  keep,
  checkTop,
  hasOwnEntry,
  within,
  inFd,
  unlessSkipped,
  isSame,
  identityAt,
  openChild,
  lookAt,
  isReadable,
  missing,
  start,
};
