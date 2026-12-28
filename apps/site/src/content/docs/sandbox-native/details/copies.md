---
title: Forks and snapshots in detail
description: What a copy holds, and all limits.
sidebar:
  label: Forks and snapshots
---

[Forks and snapshots](/tanstack-ai-adapters/sandbox-native/copies/) shows how to use them.

## Forks

A fork is a new sandbox with a copy of the workspace and the home folder. Afterwards each side changes on its own.

A fork works with `dir` too: it copies `dir` into a folder of its own in `baseDir`, and never writes or removes `dir`, also when another provider resumes the fork.

So a `filesystem.allowWrite` entry in `dir` gives a fork nothing, also when a link there leads outside, or when you moved `dir` and left a link at its old path. When you moved `dir` and left no link, the provider that resumes the fork does not know the new path, so do not list that path, or one in it, in its `filesystem.allowWrite`.

`destroy()` always removes a fork, whatever `removeOnDestroy` says. `resume()` and `destroy()` take its `id` as that of any other sandbox. A fork cannot be made when `baseDir` lies in `dir`, and `resume()` gives `null` for a fork that lies in the provider's `dir`.

## Snapshots

A snapshot is a copy of the same folders that no command can change.

It has its own folder in `baseDir`, and its `id` is that folder. It stays when its sandbox goes, and after a restart of your app, until you call `deleteSnapshot()`.

`restoreSnapshot()` makes a new sandbox from it, as often as you like. `resume()` gives `null` for the `id` of a snapshot, and `destroy()` leaves it alone.

Snapshots work only without `dir`, and `create()` refuses a `baseDir` that a `filesystem.allowWrite` entry holds, because a running command could then change a snapshot.

:::note[TanStack makes snapshots by itself when the option is on]
With `snapshots: true`, TanStack uses them by itself: `lifecycle.snapshot` of `defineSandbox()` then defaults to `"after-setup"`, so TanStack makes a snapshot after each setup and restores it when the sandbox is lost. Each one is a whole copy on your disk until TanStack replaces it, or until you call `destroy()` of the definition. Set `lifecycle.snapshot` to `"after-run"` for one after each run, or to `"none"`.
:::

## What a copy holds

- Files, links, modes and times are kept. A link stays a link, so an absolute link into the old workspace still leads there. The same holds for files that name the old folder, such as a Python virtual environment.
- The home folder is copied whole. When an agent keeps its login there, each copy has the login too.
- The files of `secrets.deny.files` are left out and never read. The temp folder is left out too.
- A fork and a restored sandbox have the model hosts, the network and the file write policy of their source. The policy of `restoreSnapshot()` can take rights away, but not add any.
- `publishPorts` holds for a fork and a restored sandbox too. On macOS they share these ports with their source, so only one server at a time can use a port, see [Open a server of the sandbox](/tanstack-ai-adapters/sandbox-native/details/network/#published-ports).
- The variables of `create()` and `env.set()` are left out. Give them to the fork with `env.set()`, or to `restoreSnapshot()` as `env`. TanStack does this for the secrets of the workspace.

## Limits

- Commands go on while the sandbox is copied. A file that changes meanwhile can be copied half old and half new, and one that goes away can make the call reject. Stop the commands that write first.
- When a copy fails, its `signal` aborts, or `destroy()` of the sandbox stops it, the call rejects and leaves nothing. A file or folder that your user cannot read makes it fail. When your process is killed during a copy, the folder stays in `baseDir`, and you can remove it.
- A copy takes no space for unchanged files on APFS on macOS, and on Btrfs and XFS on Linux. Elsewhere, as on ext4, it takes as much space as the source. The time grows with the number of files: a project with `node_modules` and 50,000 files took 12 s on a Mac and 2 to 7 s on Linux.
- On Linux, an empty folder with the mode 1700 or 3700 is left out, because this mode marks a folder that [stands in for a missing path](/tanstack-ai-adapters/sandbox-native/details/linux/#empty-folders-stand-in-for-missing-paths).
- On macOS, unix sockets are left out, hard links become separate files, and the Locked flag and access control lists (ACLs) are not copied.
- `restoreSnapshot()` needs the same `network.allow`, `network.allowLocalBinding`, `publishPorts` and `trustd` as the snapshot, unless one of the policies denies network. Otherwise it rejects. So after you change `network.allow`, `network.allowLocalBinding`, `publishPorts` or `trustd`, every run of a thread that has a snapshot fails, until you call `destroy({ threadId, runId })` of the definition.
- When a snapshot is gone or its folder was changed, `restoreSnapshot()` rejects, and so does every run of `defineSandbox()` that needs it. Call `destroy({ threadId, runId })` of the definition to start again.
- Without `snapshots: true`, the provider has no `deleteSnapshot()`. Delete your snapshots before you turn the option off.
- On Linux, a running command whose `filesystem.allowWrite` holds this `baseDir` can write a fork that is made after the command started, also when it is a command of the sandbox that you fork. A command of another provider can write a new snapshot in the same way. The next command cannot. Keep `baseDir` outside such entries.
