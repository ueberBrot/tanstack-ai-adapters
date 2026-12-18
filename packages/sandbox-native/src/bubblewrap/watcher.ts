export const watcher = String.raw`
const fs = require("node:fs");
const { basename, join } = require("node:path");
const root = process.argv[1];
const { O_DIRECTORY, O_NOFOLLOW, O_RDONLY } = fs.constants;
const skipped = ["EACCES", "ELOOP", "ENAMETOOLONG", "ENOENT", "ENOTDIR"];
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
const open = (at) => {
  const fd = fs.openSync(at, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  return { fd, identity: identityOf(fs.fstatSync(fd, { bigint: true })) };
};
const follow = (path, at, identity, release) => {
  const folders = new Map();
  let hasNamesake = false;
  const refresh = (name) => {
    const found = unlessSkipped(() => open(join(at, name)));
    const known = folders.get(name);
    if (known?.identity === found?.identity) {
      if (found) fs.closeSync(found.fd);
      return;
    }
    known?.close();
    folders.delete(name);
    if (!found) return;
    const folder = unlessSkipped(() =>
      follow(join(path, name), "/proc/self/fd/" + found.fd, found.identity, () =>
        fs.closeSync(found.fd)
      )
    );
    if (!folder) return fs.closeSync(found.fd);
    folders.set(name, folder);
    folder.scan(true);
  };
  const scan = (isNew) => {
    const entries = unlessSkipped(() => fs.readdirSync(at, { withFileTypes: true })) ?? [];
    hasNamesake = entries.some(({ name }) => name === basename(at));
    for (const entry of entries) {
      const isNewFolder = entry.isDirectory() && !folders.has(entry.name);
      if (isNew || isNewFolder) say("rename", join(path, entry.name));
      if (isNewFolder) refresh(entry.name);
    }
  };
  const isGone = () =>
    unlessSkipped(() => identityOf(fs.statSync(root, { bigint: true }))) !== identity;
  const watcher = fs.watch(at, (type, name) => {
    if (name === null) return scan(false);
    if (name === basename(at)) {
      if (path === "" && isGone()) end("the folder is gone");
      const hadNamesake = hasNamesake;
      scan(false);
      if (!hadNamesake && !hasNamesake) return;
    }
    say(type, join(path, name));
    refresh(name);
  });
  watcher.on("error", end);
  const close = () => {
    watcher.close();
    release();
    for (const folder of folders.values()) folder.close();
  };
  return { close, identity, scan };
};
try {
  follow("", root, identityOf(fs.statSync(root, { bigint: true })), () => {}).scan(true);
} catch (error) {
  end(error);
}
isReady = true;
say();
`;
