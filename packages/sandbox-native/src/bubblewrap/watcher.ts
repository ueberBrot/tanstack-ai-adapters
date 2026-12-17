export const watcher = String.raw`
const fs = require("node:fs");
const { basename, join } = require("node:path");
const root = process.argv[1];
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
const identityOf = (path) => {
  const stats = unlessSkipped(() => fs.lstatSync(join(root, path), { bigint: true }));
  return stats?.isDirectory() ? [stats.dev, stats.ino, stats.birthtimeNs].join() : undefined;
};
const follow = (path, identity) => {
  const at = join(root, path);
  const folders = new Map();
  let hasNamesake = false;
  const refresh = (name) => {
    const found = identityOf(join(path, name));
    const known = folders.get(name);
    if (known?.identity === found) return;
    known?.close();
    folders.delete(name);
    const folder = found && unlessSkipped(() => follow(join(path, name), found));
    if (!folder) return;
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
  const watcher = fs.watch(at, (type, name) => {
    if (name === basename(at)) {
      if (path === "" && identityOf("") !== identity) end("the folder is gone");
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
    for (const folder of folders.values()) folder.close();
  };
  return { close, identity, scan };
};
try {
  follow("", identityOf("")).scan(true);
} catch (error) {
  end(error);
}
isReady = true;
say();
`;
