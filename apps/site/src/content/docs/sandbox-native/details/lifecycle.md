---
title: Lifecycle in detail
description: How sandboxes are created, resumed and removed.
sidebar:
  label: Lifecycle
---

## What `create()` takes from TanStack

The provider takes the `SandboxCreateInput` that `withSandbox()` passes:

- `policy.capabilities.network: "deny"` (or a `policy.default` of `"deny"` without a network rule) gives the sandbox no network at all, the model hosts of the adapter included: no proxy channel, no proxy variables, and no network rule other than for unix sockets in the sandbox's own folders. `"allow"` and `"ask"` keep the allow-list; the harness adapter asks.
- `adapterName` opens the model hosts of that harness adapter: `claude-code`, `codex` or `grok-build`. Any other name opens nothing. The provider keeps the name in the sandbox's record, so a resumed sandbox has the same hosts.
- `policy.capabilities.fileWrite: "deny"` makes the workspace read-only for commands. The home and temp folders and the `filesystem.allowWrite` entries stay writable, and TanStack's own setup still writes through `sandbox.fs`, except the `filesystem.denyWrite` paths.
- `policy.commands` is enforced by the harness adapter, as with `localProcessSandbox`, not by the provider.
- `env`, `signal` and `workspace.root` are honored. TanStack itself sets up `workspace.source`, `setup` and `secrets` through the handle.

## The `id` of a sandbox

`id` names one sandbox. `create()` with the `id` of a live sandbox destroys that sandbox first. TanStack does this when an instance record is older than `lifecycle.snapshotMaxAge`.

The provider knows only the `id`s that it created itself. After a restart of your app, `create()` with the `id` leaves the earlier sandbox and its folder alone, also when you resumed it or restored it from a snapshot, because another process may still use it. Remove it with `destroy()` and its folder as the `id`.

When `create()` cannot destroy the live sandbox, it rejects, and the next `create()` with the `id` tries again.

## Calls at the same time

The calls of one provider on one sandbox run one at a time, in the order you make them: `create()` with its `id`, `resume()`, `destroy()` and `handle.destroy()`.

`fork()` and `snapshot()` do not wait for each other and keep no other call waiting, because a running command can make a copy last for ever. A `destroy()` of the sandbox, or a `create()` that replaces it, stops a copy that is not done: `fork()` or `snapshot()` then rejects and leaves nothing.

Two providers with the same `baseDir` do not wait for each other, so do not call both on one sandbox at the same time.

`handle.destroy()` acts only while the provider holds that handle: from `create()` or `resume()` until a `destroy()` removed the sandbox's folders, or a later `resume()` or `create()` took its place. Once a `destroy()` removed the folders, it resolves. After a later `resume()` or `create()` took its place, it returns the result of the handle's earlier `destroy()`, so it never closes a handle that a later `resume()` returned.

A signal that aborts while a call waits stops it before it does anything. A `destroy()` that has started runs to its end, and then rejects with the abort.

## When the folder of a sandbox goes away

`destroy()` removes the sandbox's folder. With `removeOnDestroy: false` and no `dir`, the workspace in it stays.

TanStack keeps the sandbox after a run that completes or fails, so that the next run of the same thread can resume it. When a run is aborted, TanStack destroys its sandbox, unless the run is set up to go on without its client. If you never resume, set `lifecycle: { destroyOnComplete: true }` in `defineSandbox()`.

TanStack keeps the ids of its sandboxes in memory unless you give it a store that lasts, for example in the `instances` option of `withSandbox()`. Without one, sandboxes that are still there when your app ends are never resumed, and their folders stay in `baseDir`.

The default `baseDir` is the system temp folder, which the system empties by itself: macOS on a restart, and it may also remove files there that nobody used for three days. On Linux this depends on the distribution. For sandboxes that must last longer, set `baseDir` to another folder.

## When your process can exit

As in `localProcessSandbox`, a sandbox that you do not destroy keeps its folder and does not stop your process from exiting.

If the proxy of the sandbox cannot let your process exit, for example on a runtime whose connections do not tell their server, it logs a warning, and the sandbox keeps your process alive. On macOS this lasts also after `destroy()`, as long as the provider keeps the port of the sandbox's channel bound, see Network under [What the sandbox protects](/tanstack-ai-adapters/sandbox-native/details/protection/#what-the-sandbox-protects), until 64 more sandboxes of the provider are destroyed.

With Node.js and Bun, the proxy lets your process exit. An open `sandbox.fs.watch` or a running command, also one from `spawn()`, keeps it alive. Stop the watch, and end the command. A connection to a server that does not end its side keeps your process alive for up to 10 minutes after its command ended.

## Resume and destroy in a new process

The handle's `id` is the sandbox's folder. `resume({ id })` and `destroy({ id })` also work in a new process, for example after a restart.

They act only on a folder directly in `baseDir` whose name starts with `tanstack-sandbox-`, and a resumed sandbox keeps the network and file write policy of its `create()`.

### The record of a sandbox

The provider keeps the network and file write policy in a record that no command of any provider can write, also when its `filesystem.allowWrite` holds the sandbox's folder.

On macOS the record is the extended attribute `tanstack-seatbelt.record` of that folder. On Linux it is a file in `~/.local/state/tanstack-ai-sandbox-native`, or in `$XDG_STATE_HOME/tanstack-ai-sandbox-native`, which commands cannot see and `sandbox.fs` refuses, also when `dir` holds it. Forks leave it out.

Two processes with a different `XDG_STATE_HOME` do not know each other's sandboxes: they cannot resume or destroy them, a command that may write the other's `baseDir` can write its sandboxes, and one that sees it can connect to the unix sockets of its commands.

The record also says whether the workspace is a new folder or `dir`, which folders the workspace and the sandbox's folder are (device, inode and the time they were made), and `removeOnDestroy`.

### When folders changed

`resume()` and `destroy()` go by the record, not by the provider's options. When the provider's `dir` or `removeOnDestroy` differs from the record, or the user replaced the workspace folder, `resume()` resolves with `null` and `destroy()` removes only what lies in the sandbox's folder, never `dir`.

When `destroy()` would remove `dir`, but your user may not look at it or at the folder that a linked `dir` leads to, it rejects and names the folder. This happens when a folder above it is closed, or when a command forbade it with an access control list on macOS. Give your user that right again, on macOS with `chmod -N`, and call `destroy()` again.

When `dir` now leads to the same folder through other links, `resume()` works and `destroy()` keeps `dir`. When the sandbox's folder is not the one the record names, for example a copy, both leave it alone. When nothing is there, `destroy()` on Linux removes the record.

`resume()` refuses a sandbox whose workspace, home or temp folder is no longer a folder, for example a symbolic link.

### File systems with less information

On a Mac volume without extended attributes, such as exFAT, macOS keeps them in a `._` file that commands or `sandbox.fs` could write, so `resume()` refuses every sandbox there, and `destroy({ id })` in a new process keeps `dir`.

On a file system that does not tell when a folder was made, a new folder can look like the old one, so `destroy()` never removes `dir` there.

On macOS a folder with the same device and inode counts as another one only when it was made more than a second later than the recorded one, because a command can move that time back, and exFAT can show it a second later. This leaves three limits on macOS:

- A folder on another volume looks like `dir` when it has the same path, device number and inode and is not more than a second newer.
- FAT32 keeps the time in steps of two seconds, and exFAT can show it in steps of one second. A folder that you make again within about two seconds can look like the old one.
- When the time becomes later by more than a second, the old folder looks like a new one. A command can set it, and FAT32 keeps local time, so a change of your time zone can move it. Then `resume()` resolves with `null` and `destroy()` keeps `dir`.

## Durable runs

Durable runs write their journals from inside the sandbox to `/tmp/tanstack-runs`, TanStack's default for `durability.journal`. Add that folder to `filesystem.allowWrite` when you use them. It is not writable by default because every sandbox on the machine shares it: a command could then append to another sandbox's journal, including a false end of run, and so change what that sandbox's client sees.
