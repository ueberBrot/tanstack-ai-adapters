export const inotify = String.raw`
const inotify = () => {
  if (process.platform !== "linux" || !["x64", "arm64"].includes(process.arch)) {
    throw new Error("unsupported inotify ABI");
  }
  const { dlopen, read } = require("bun:ffi");
  const { getSystemErrorName } = require("node:util");
  const libc = dlopen("libc.so.6", {
    inotify_init1: { args: ["i32"], returns: "i32" },
    inotify_add_watch: { args: ["i32", "buffer", "u32"], returns: "i32" },
    inotify_rm_watch: { args: ["i32", "i32"], returns: "i32" },
    __errno_location: { args: [], returns: "ptr" },
  });
  const kernel = libc.symbols;
  const errno = kernel.__errno_location();
  if (!Number.isSafeInteger(errno) || errno <= 0) throw new Error("invalid errno address");
  const check = (result, allowed) => {
    if (result >= 0) return result;
    const code = getSystemErrorName(-read.i32(errno));
    if (code === allowed) return;
    throw Object.assign(new Error("inotify: " + code), { code });
  };
  const closeOnExec = 0x80000;
  const onlyDir = 0x01000000;
  const changes = 0x02 | 0x04;
  const renames = 0x40 | 0x80 | 0x100 | 0x200;
  const deleteSelf = 0x400;
  const moveSelf = 0x800;
  const unmount = 0x2000;
  const overflow = 0x4000;
  const ignored = 0x8000;
  const mask = onlyDir | changes | renames | deleteSelf | moveSelf;
  const folders = new Map();
  const buffer = Buffer.alloc(65536);
  let queue = check(kernel.inotify_init1(closeOnExec));
  const closeQueue = () => {
    const fd = queue;
    queue = -1;
    if (fd >= 0) fs.closeSync(fd);
  };
  let last = 0;
  const watch = (folder, fd) => {
    const path = Buffer.from(inFd(fd) + "\0");
    let wd = check(kernel.inotify_add_watch(queue, path, mask));
    const previous = folders.get(wd);
    if (previous && previous !== top && previous.identity.key === folder.identity.key) {
      for (let at = folder.parent; at; at = at.parent) {
        if (at === previous) throw new Error("inotify directory cycle");
      }
      unfollow(previous);
      previous.parent.folders.delete(previous.name);
      wd = check(kernel.inotify_add_watch(queue, path, mask));
    }
    if (wd <= last) throw new Error("inotify watch descriptor reused");
    last = wd;
    folders.set(wd, folder);
    return {
      close() {
        if (folders.get(wd) !== folder) return;
        folders.delete(wd);
        check(kernel.inotify_rm_watch(queue, wd), "EINVAL");
      },
    };
  };
  const dispatch = (wd, flags, name) => {
    if (flags & overflow) {
      const fd = openTop();
      if (fd === undefined) throw new Error("cannot reach root after inotify overflow");
      try {
        checkTop("rename");
        folders.clear();
        closeQueue();
        queue = check(kernel.inotify_init1(closeOnExec));
        last = 0;
        top.watcher = watch(top, fd);
      } finally {
        fs.closeSync(fd);
      }
      rescan();
      return;
    }
    const folder = folders.get(wd);
    if (folder === undefined) return;
    if (flags & (deleteSelf | unmount | ignored)) {
      if (folder === top) end("the folder is gone");
      if (flags & ignored) folders.delete(wd);
      unfollow(folder);
      folder.parent.folders.delete(folder.name);
      return;
    }
    changed(folder, flags & (renames | moveSelf) ? "rename" : "change", name);
  };
  const listen = () => {
    while (true) {
      const bytes = fs.readSync(queue, buffer);
      if (!Number.isInteger(bytes) || bytes <= 0 || bytes > buffer.length) {
        throw new Error("invalid inotify read");
      }
      for (let offset = 0; offset < bytes;) {
        if (bytes - offset < 16) throw new Error("short inotify header");
        const wd = buffer.readInt32LE(offset);
        const flags = buffer.readUInt32LE(offset + 4);
        const size = buffer.readUInt32LE(offset + 12);
        offset += 16;
        if (size > bytes - offset || size % 16 !== 0) throw new Error("invalid inotify length");
        let name = ".";
        if (size > 0) {
          const field = buffer.subarray(offset, offset + size);
          const end = field.indexOf(0);
          if (end <= 0) throw new Error("invalid inotify name");
          name = field.toString("utf8", 0, end);
          if (name === "." || name === ".." || name.includes("/")) throw new Error("invalid inotify entry");
        }
        dispatch(wd, flags, name);
        if (flags & overflow) break;
        offset += size;
      }
    }
  };
  return {
    watch,
    listen,
    close() {
      closeQueue();
      libc.close();
    },
  };
};
`;
