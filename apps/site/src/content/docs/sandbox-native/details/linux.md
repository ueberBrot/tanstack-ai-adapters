---
title: Linux in detail
description: More limits and special cases on Linux.
sidebar:
  label: Linux
---

[Linux](/tanstack-ai-adapters/sandbox-native/linux/) has the setup for containers and hardened kernels. Protection in detail has the limits for [named pipes](/tanstack-ai-adapters/sandbox-native/details/protection/#named-pipes-of-your-programs-linux) and [vsock](/tanstack-ai-adapters/sandbox-native/details/protection/#vsock-linux).

## Tools that bring their own sandbox on Ubuntu 24.04

AppArmor on Ubuntu 24.04 lets no program make user namespaces without a profile. Ubuntu 26.04 loads the profile for bubblewrap by itself. [That profile](/tanstack-ai-adapters/sandbox-native/install/) lets no command in the sandbox make namespaces of its own, so a tool that brings its own bubblewrap sandbox fails there. If you need such a tool, write the profile below to `/etc/apparmor.d/bwrap` instead and load it with `apparmor_parser -r`. It lets every program use bubblewrap to make namespaces, which is what Ubuntu wants to stop. It is not tested.

```text
abi <abi/4.0>,
include <tunables/global>
profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
}
```

## Non-local addresses

`net.ipv4.ip_nonlocal_bind` and `net.ipv6.ip_nonlocal_bind` must be `0`, as they are by default. Some load balancers set them to `1`. The proxy then takes every address for one of your computer and refuses it, unless `network.allow` names the address.

## IPv6 addresses from a `local` route

The proxy does not know an IPv6 address that only a `local` route gives to your computer, as in `ip -6 route add local 2001:db8::/64 dev lo`. It treats such an address as a public host. Do not use `network.allow: "all"` there when a service listens on every address.

## The rules of a command cover what exists when it starts

Seatbelt checks every access, bubblewrap sets up the folders once per command. When you, or another provider, add a secret file, a `filesystem.denyWrite` file, a unix socket or a sandbox in a folder that a running command sees, that command can use it. The next command cannot.

The same holds for a mount that your system adds while a command runs, such as a USB stick: where the system shares its mounts, as most do with systemd, the command sees it and can write to it. Keep this in mind for long commands that you start with `spawn()`.

## Empty folders stand in for missing paths

While a command runs, each denied path that does not exist yet is an empty folder in `dir` or the `filesystem.allowWrite` entry, also for you, so that no command can create it. You and `sandbox.fs` see in it a folder `tanstack-sandbox-hold-…` for each command that needs it.

The folder goes when the last command that needs it ends, also when commands of several processes run at the same time. An empty folder of your own stays, unless it has the mode 1700 that marks a stand-in.

If your process is killed with SIGKILL, the stand-in stays, and you can remove it. When you put a file into a stand-in, the folder stays too, and only you can open it. On a file system without modes, such as FAT, commands that run at the same time can also leave one behind.

The calls of `sandbox.fs` that write make these folders too, and `sandbox.fs.mkdir()` of such a path fails. The calls that only read, and `fs.watch`, make none.

## A record that cannot be read stops `create()`

The provider hides other sandboxes by their records. When it cannot read one, or finds no folder name in it, `create()` and every command reject with the name of the file. Remove the file when its sandbox is gone.

The same happens when the system reports an error for the folder of another sandbox, or gives no answer for 10 seconds, as for one on a network drive that hangs. `create()` also refuses when `/proc/self/mountinfo`, the list of mounts, cannot be read.

## Network drives that hang

A network drive that hangs can block `create()` when it holds a path of yours. There is no time limit for `dir`, `baseDir`, the `filesystem.allowWrite`, `filesystem.denyWrite` and `secrets.deny.files` entries, the folders of `PATH` and the unix sockets of your programs.

Node.js also cannot stop a file system call that hangs. Each one keeps one of the 4 threads that Node.js has for files, also after `create()` rejected, and with 4 of them every file call of your process waits. Set `UV_THREADPOOL_SIZE` higher, or remove the drive, when that happens.

## The kernel's keys

A command can read the keys in the session keyring that your process has, for example with `keyctl`. Few programs keep secrets there. Start your process with `keyctl session - <command>` to give it an empty one.

## Each command has its own `/tmp` and its own loopback

A server that one command starts cannot be reached from another command or from your network, and from you only on a port of `publishPorts`. Leave files for a later command in `$TMPDIR`.

## Some folders are mounts of their own

These are the folders above a denied path and above a unix socket of your programs. `mv` to or from such a folder copies the files, and a hard link into it fails.

## Folders that your user may not list

A folder that your user may not list is hidden whole when a command could reach something in it that must be hidden: a unix socket, a second mount of a denied path, or another sandbox. bubblewrap cannot hide a single file there. For a second mount of a `filesystem.denyWrite` path, the whole folder is read-only instead.

A command can close a folder that it may write, with `chmod 000`: then this holds for the next command too. When your user may not enter a folder above a denied path, the provider cannot see whether that path leads elsewhere. So `create()`, and every command and file call after a command ran `chmod 000 .github`, reject and name the folder until you run `chmod u+rwx .github`.

The same happens in `dir` or a `filesystem.allowWrite` entry when your user may not list or not write that folder and the denied path does not exist yet, and when your user may not list the folder of a `*` entry. A denied path that exists in a read-only folder works.

When the hidden folder is one that the sandbox mounts itself, such as `dir`, a `filesystem.allowWrite` entry, or the folder that holds the sandbox's home or temp folder, or when it holds a folder of `PATH` or the folder of the Node.js or Bun program that runs your process, `create()` refuses and names both. `create()` also refuses when `/proc/net/unix`, the list of open sockets, cannot be read.

## When your process runs as root

Commands then have no root powers. They cannot read or write files of other users that their modes protect. A command with network also starts the Node.js or Bun of your process, so that program must lie where every user can reach it, not in the private home folder of another user.

## Many files in the folder of a `*` entry

A `filesystem.denyWrite` entry such as `data/*.json` needs one mount per file in that folder, and bubblewrap gets slow with many. A command takes about 0.1 s to start with 100 files there, 0.5 s with 500 and 2 s with 1,000. With more than about 2,500 it fails.

## Single executable files

On Linux, the sandbox starts the runtime of your process again for each command with network, so `create()` refuses a Node.js single executable. Run the app with `node` or `bun`, or compile it with `bun build --compile`. Electron is not tested.
