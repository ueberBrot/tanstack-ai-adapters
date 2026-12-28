---
title: Files and processes in detail
description: File events, signals and size limits.
sidebar:
  label: Files and processes
---

## File events

`sandbox.fs.watch` reports file events as `localProcessSandbox` does, so TanStack's `watchWorkspace` gets native events. It does not follow symbolic links.

When your callback throws, or returns a promise that rejects, the provider logs a warning, and the watch goes on. The next event does not wait for that promise.

If the watcher of a running watch ends by itself, for example because Linux has no inotify watch left or the workspace folder is gone, the provider logs a warning, and the next `sandbox.fs.watch` starts a new watcher.

### Linux

When commands change tens of thousands of files at once, Linux can drop events without a warning. A higher `fs.inotify.max_queued_events` helps. On Linux, a watch leaves out files and folders whose path below the watched folder is longer than 4,095 bytes, because no program can open such a path.

### File systems without birth times

On Linux with Node.js, on a file system that does not tell when a folder was made, such as NFS, 9p or ext4 with 128-byte inodes, Node.js reports a change of a folder's attributes as a rename.

There, after a `touch` or `chmod` of the workspace folder itself, the watcher goes on while Linux still lists its watch of that folder, and ends, with the warning above, when it cannot read that list.

A `touch` or `chmod` of a folder in the workspace makes the watcher read that folder again and report each of its entries once more. A folder below it that cannot be read at that moment, as after `chmod 311`, is followed again only at the `chmod` that gives the right back, and files made in it meanwhile are reported only then.

On such a file system the same happens, also on Bun, when a folder in the workspace is removed and made again before the watcher looks, and a folder in the new one cannot be read.

### Folders that the watcher cannot read

On Linux, while a folder above the workspace folder cannot be passed through, as after `chmod 644`, the watcher still reports the events it gets, but it cannot look into a new folder. No event comes when that folder can be passed through again, so the watcher looks into such a folder at the next event in the workspace or home folder after that. Until then, changes in the new folder are not reported.

### Bun

On Bun, `chmod 644` of a folder in the workspace can also report a path in that folder with the folder's own name: Bun reports the folder's own event under that name, and the watcher cannot look into the folder to tell it from an entry of that name.

When a scan finds an entry with the workspace folder's name gone, the watcher reports its removal immediately and ignores the matching Bun notification if it arrives within a few milliseconds. A late notification can still repeat the event.

If the workspace folder itself is renamed, Bun can report `rename <name>` for an entry of that name that never existed.

### Systems without a list of watches, such as gVisor

Without birth times and without Linux's list of watches, as on gVisor, an entry with the name of the workspace folder that is made and removed before the watcher looks ends the watcher: it cannot tell that from the workspace folder made again with the same inode.

One case of the reverse is a known limit. On Bun without birth times, when the watcher has no line of its watch in that list, as on gVisor, or cannot read the list at that moment, a workspace folder that is removed, made again with the same inode, made unreadable with `chmod 311`, and given an entry of its own name, all before the watcher looks, does not end the watcher. It goes on with the watch of the removed folder and reports nothing more.

Without birth times, when Linux drops events while the watcher cannot read a folder, it can follow each folder in that folder anew, and report their entries again, each time it looks at that folder after that, even before it can read the folder.

## Signals

The `kill()` of `spawn()` takes a signal as `localProcessSandbox` does: a standard signal of this system by its name, such as `"SIGTERM"`, or any number that the system takes, 0 to 31 on macOS and 0 to 64 on Linux.

0 sends nothing and only checks that the command runs, and 34 to 64 are the real-time signals of Linux.

Every other name or number rejects with a `TypeError` and sends nothing, such as a name of another system, `SIGPWR` on macOS or `SIGINFO` on Linux, a negative number or one with a fraction. `localProcessSandbox` sends `SIGTERM` for `NaN`, through a quirk of Node.js' `process.kill()`; here `NaN` rejects too.

`kill()` sends the signal by its number, so it also sends `SIGEMT` (7) on macOS, which Node.js and Bun do not know by name.

On macOS, a command that a signal without a name in Node.js or Bun ends, such as `SIGEMT`, gets the exit code 0, as in `localProcessSandbox`, because the runtime reports neither a code nor a signal for it.

On Linux, bubblewrap gives every command that a signal ends 128 plus the number of the signal, as a shell does, also for a real-time signal: 168 for 40.

## Size limits

The provider keeps at most 100 MiB of the `stdout` of an `exec()` in the memory of your process, and at most 100 MiB of its `stderr`. When one of them is larger, the provider stops the command, and the call rejects with an error that names the limit.

`sandbox.fs.read()` and `readBytes()` do the same for a file above 100 MiB. `localProcessSandbox` has no such limit.

For more output, use `spawn()`, which streams it and has no limit, also to read a large file, for example with `cat`.

### Save the files of a run

TanStack's `captureSandboxFiles()` reads every file of the workspace with `readBytes()`, so one file above 100 MiB makes it fail. With the `snapshots` option of `withSandbox()`, TanStack calls it at the end of each run. Leave such files out with `exclude` in the snapshot policy. Your function replaces TanStack's own, which leaves out `.git`, `node_modules` and `.env` files, so call that one too:

```ts
import { defaultSandboxSnapshotPolicy } from "@tanstack/ai-sandbox";

const { exclude } = defaultSandboxSnapshotPolicy();

const middleware = withSandbox(sandbox, {
  snapshots: {
    persistence,
    checkpoints,
    policy: {
      exclude: (path, kind) =>
        path === "recordings" || exclude?.(path, kind) === true,
    },
  },
});
```

## Stopped writes

When `destroy()` or its `signal` stops a `sandbox.fs.write()`, the file can stay empty or hold only the first part of the data, also in your own `dir`.
