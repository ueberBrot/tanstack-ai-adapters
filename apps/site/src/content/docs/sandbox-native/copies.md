---
title: Forks and snapshots
description: Copy a sandbox, or save it and restore it later.
---

A fork is a second sandbox that starts as a copy of the first one. A snapshot is a saved copy. The commands of its sandbox cannot change it. Both are off by default.

## Fork a sandbox

```ts
const provider = seatbeltSandbox({ fork: true });

const sandbox = await provider.create({});
const copy = await sandbox.fork?.();
```

The fork has a copy of the workspace and of the sandbox's home folder. After that, each side changes on its own.

A fork also works with `dir`. It copies the folder and never writes to the original. The first sandbox still writes in your real folder.

## Save and restore a sandbox

```ts
const provider = seatbeltSandbox({ snapshots: true });

const sandbox = await provider.create({});
const snapshot = await sandbox.snapshot?.("before the upgrade");

await sandbox.destroy();

if (snapshot) {
  const snapshotId = snapshot.id;
  const restored = await provider.restoreSnapshot?.({ snapshotId });

  await provider.deleteSnapshot?.({ snapshotId });
}
```

Snapshots work only without `dir`. You can restore a snapshot as often as you like. It stays until you delete it, even after a restart of your app. But the default place is the system temp folder, and the system can empty it. Set `baseDir` to another folder for snapshots that must last.

:::note[TanStack makes snapshots by itself when the option is on]
`defineSandbox()` then saves a snapshot after each setup. Set `lifecycle.snapshot` to `"after-run"` to save one after each run, or to `"none"` to save none.
:::

## What a copy holds

- It keeps files, links, file permissions and times.
- It leaves out the files in `secrets.deny.files` and the temp folder.
- It leaves out the environment variables that you gave the first sandbox with `create()` or `env.set()`. Give them to the copy again. The variables in `passEnv` come from your computer, so the copy gets them too.
- It has the home folder with every login in it.
- It has the same network rules.

## Limits

- Commands keep running during a copy. Stop the ones that write first, or a file can be half old and half new.
- A file that your user cannot read makes the copy fail.
- A copy needs no space for unchanged files on APFS, Btrfs and XFS. On ext4, it needs as much space as the original.
- Many files take time. A project with 50,000 files took 12 seconds on a Mac and 2 to 7 seconds on Linux.
- After you change `network.allow`, `network.allowLocalBinding`, `publishPorts` or `trustd`, an old snapshot cannot be restored, unless its policy denied the network.

The README lists [all details](https://github.com/ueberBrot/tanstack-ai-adapters/blob/main/packages/sandbox-native/README.md#forks-and-snapshots).
