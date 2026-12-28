---
title: Options in detail
description: Every rule and every special case of the options.
sidebar:
  label: Options
---

[Options](/tanstack-ai-adapters/sandbox-native/options/) has a short table of all options. This page has the rules and the special cases.

## Paths

A path is absolute or starts with `~/`. A `/` at the end, `//` and `.` change nothing.

After a symbolic link, `..` can mean two folders. `dir` and `baseDir` take it from the path as written, as `localProcessSandbox` does. `filesystem.allowWrite` takes it as the system does. `filesystem.denyWrite` and `secrets.deny.files` deny both.

`create()` refuses `dir` and any entry of these three lists that leads through more than 32 links, except a relative `filesystem.denyWrite` entry on macOS: such a path leads nowhere there.

## Folders

### `dir`

The host folder behind the workspace, as in `localProcessSandbox`. Commands run and write in it. Without it, each sandbox gets a new folder in `baseDir`.

### `baseDir`

The folder in which each sandbox gets its own folder, as in `localProcessSandbox`. Defaults to the system temp folder.

It may be a symbolic link only in a folder that your process cannot write, such as `/tmp` on macOS, and must lead to the same folder for the provider's whole life.

With `dir` and `removeOnDestroy: true`, it must lie outside `dir`, also outside the folder that a linked `dir` leads to: `destroy()` removes the folder or the link, and a path through `dir` then leads nowhere. Otherwise `create()` fails.

### `removeOnDestroy`

Whether `destroy()` removes the workspace folder, as in `localProcessSandbox`. Defaults to `true` without `dir` and `false` with it.

When `dir` is a symbolic link, `destroy()` removes the link and keeps the folder it leads to. When it cannot remove the link, it still removes the sandbox's own folders, and then rejects.

### `filesystem.allowWrite`

More folders and files that commands may write. Commands cannot put a symbolic link in place of an entry, and cannot create, remove or rename a folder above it.

The provider resolves each entry once, following links and `..` as the system does, and grants the folder it reaches.

It drops an entry that the sandbox reaches through its workspace, home or temp folder or through another entry that it grants, also when a link there points outside: a command could point that link elsewhere for a later sandbox. For a fork, it also drops an entry that leads through `dir`. List the target of such a link instead.

The relative `filesystem.denyWrite` entries still apply to the folder that a dropped entry reaches in the workspace, home or temp folder.

Without relative `filesystem.denyWrite` entries, the folders above a dropped entry stay free, so on macOS `npm ci` can still remove `node_modules` when an entry lies inside it. With them, `npm ci` fails there and leaves `node_modules` nearly empty.

On Linux, `create()` makes a missing entry as a folder, except where a deny rule or a read-only workspace lets no command make it, and a command can change a listed file but not replace it with another one.

### `filesystem.denyWrite`

Files and folders that commands and `sandbox.fs` may not write in `dir` and in the `filesystem.allowWrite` entries, also when the policy denies file writes. They can neither create, change, remove, rename, link nor change extended attributes of them, nor remove or rename a folder above them or `dir` or the `filesystem.allowWrite` entry they lie in.

An entry is a path. An absolute or `~/` path applies as given. Any other path applies only in `dir` and in each `filesystem.allowWrite` entry.

Its last name may hold `*` for any part of that name, as in `.github/workflows/*.yml`, so every folder above a match is a path that the provider keeps in place. `*` never matches `/`. It is refused in a folder name, because a command could make a folder of a new name and move it into place, and so is `?`.

When the path of an entry leads through a symbolic link, macOS also protects what it leads to when the sandbox opens, and Linux refuses the entry in `create()`. macOS ignores a link that leads to `dir`, to a `filesystem.allowWrite` entry or to a folder above one, because commands could then write nothing there.

When a folder on the way cannot be read, `create()` fails. When a folder above a `*` entry is a link, commands on macOS can write nothing in the folder that it leads to.

A file that a `*` entry matches, or that lies in a protected folder, can be a link itself: the link is protected, the file that it leads to is not. List that file too.

On macOS paths ignore case, also on a case-sensitive volume. On Linux case counts, commands can create no new name at all in a folder of a `*` entry, and a `*` entry directly in `dir`, such as `.env*`, is refused: name the files instead.

## Network

### `network.allow`

The hosts that commands may reach: `api.github.com`, `*.example.com` (all subdomains, not `example.com` itself) or an IP address. Ports are not part of an entry. `"all"` allows every public host. By default, a sandbox allows only the model hosts of the adapter that creates it. See [Network access](/tanstack-ai-adapters/sandbox-native/details/network/).

### `network.onBlocked`

A function that the provider calls for each request that the network rules refuse, with `sandboxId`, `host`, `port` and `reason`. The command gets its answer without waiting for it.

When it throws or rejects, the provider logs a warning. While 100 calls of a sandbox have not settled, the provider skips further calls for it.

### `network.reportBlocked`

Sends each request that the network rules refuse as a `sandbox.network.blocked` event into the chat stream. Defaults to `false`. It needs the bridge middleware, and works with and without `network.onBlocked`. See [Network access](/tanstack-ai-adapters/sandbox-native/details/network/).

### `network.allowLocalBinding`

Lets a test suite start its own server and call it on loopback without the proxy (`NO_PROXY` names loopback). Defaults to `false`.

On macOS it opens more than that: commands may listen on every TCP port and connect straight to any port of your Mac, see the warning.

On Linux every command has its own loopback, so the option opens only the tool bridges of the sandbox's run that were open when the command started.

It has no effect when the policy denies network.

:::caution[On macOS, this option opens more than the test server]
On macOS with `network.allowLocalBinding: true`, a command's server may be reachable from your network. Seatbelt cannot limit a listener to loopback: its address filter knows only "this Mac", so a command can listen on every interface, also on `0.0.0.0` and on your Wi-Fi address, and other machines can connect unless a firewall stops them. Treat the option as an open port into the sandbox.

A command can also connect to every port of your Mac, on loopback and on its other addresses: your local databases and dev servers, the tool bridges of other runs, and the proxy channel of every other sandbox in your process, which forwards to the hosts on that sandbox's allow-list.

It can listen on a port before a program on your Mac that expects it, such as the login callback of a CLI. A process that outlives `destroy()` keeps all of this.

Without it, a test server can still listen on a unix socket in the sandbox's home or temp folder, or in its workspace without `dir`.
:::

### `publishPorts`

TCP ports of the sandbox that you can reach from your computer with `ports.connect()`, as in `dockerSandbox`. Defaults to none. On macOS, commands may listen on these ports, also on every interface. It has no effect when the policy denies network. See [Open a server of the sandbox](/tanstack-ai-adapters/sandbox-native/details/network/#published-ports).

## Secrets

### `passEnv`

Host environment variables that commands get. Commands always get `PATH`, `LANG` and `LC_ALL`, and no other host variable unless you list it.

### `secrets.deny.env`

Environment variables that are never in a command's environment, even when `passEnv`, the sandbox's `env` or a command's `env` sets them. A command can still read them from the environment of your process, see [What it does not protect](/tanstack-ai-adapters/sandbox-native/details/protection/#what-it-does-not-protect).

### `secrets.deny.files`

Files and folders that commands can neither read nor change. They add to the defaults: `~/.ssh`, `~/.aws`, `~/.azure`, `~/.config/gcloud`, `~/.config/gh`, `~/.docker`, `~/.git-credentials`, `~/.gnupg`, `~/.kube`, `~/.netrc` and, on macOS unless `keychain` is `true`, `~/Library/Keychains`. `create()` refuses an entry that holds `dir` or `baseDir`.

### `scrubEnv`

Environment variables that no command gets, as in `localProcessSandbox`. The same as `secrets.deny.env`.

## Copies

### `fork`

Turns on `fork()` of a sandbox. Defaults to `false`: `fork()` then throws an `UnsupportedCapabilityError`. See [Forks and snapshots](/tanstack-ai-adapters/sandbox-native/details/copies/).

### `snapshots`

Turns on `snapshot()` of a sandbox, and `restoreSnapshot()` and `deleteSnapshot()` of the provider. Defaults to `false`. It works only without `dir`. With `true`, `defineSandbox()` makes a snapshot after every setup by itself, see [Forks and snapshots](/tanstack-ai-adapters/sandbox-native/details/copies/).

## Only on macOS

### `keychain`

Lets commands use your login Keychain. Defaults to `false`. A sandbox whose `~/Library` is no folder, for example because a command put a file there, gets no link to your Keychain.

:::caution[Commands can read more than the login of the agent]
With `keychain: true`, every command can ask macOS for any item in your login Keychain that a command line tool may read without a prompt. That includes the logins that `gh`, `git` or Claude Code keep there, not only the login of the agent you run. Use a token in the environment instead when you can.
:::

### `trustd`

Lets commands check certificates with `trustd`, the service of macOS. Defaults to `false`: commands then use the root certificates in `/etc/ssl/cert.pem`, which `SSL_CERT_FILE` names.

Codex, `gh`, `git`, `uv` and `cargo` work with that, and so do programs in Go that target Go 1.27 or later. A program that ignores the file fails with `OSStatus -26276`.

For a current `pip`, set `PIP_USE_DEPRECATED=legacy-certs` in the sandbox's `env` instead.

:::caution[With trustd, a command can send data to every host]
With `trustd: true`, a command can send data to any host, also to one that is not in `network.allow`. `trustd` is the macOS service that checks certificates. It fetches the URLs that a certificate names, outside the sandbox and its proxy, and a command can make a certificate with any URL. So can a process that outlives `destroy()`. It stays closed when the policy denies network.
:::

## Warnings

### `logger`

An object with a `warn(message, meta)` function that gets every warning of the provider, as in `localProcessSandbox`. `meta.error` holds the message of the error behind the warning, when there is one.

An error that `warn` throws, or a promise of it that rejects, is ignored.

Without `logger`, the warnings go to the console, while TanStack's own providers are silent. To silence this one, pass a `warn` that does nothing.

## Options that are not valid

An invalid option, or one the provider does not know, throws a `TypeError` that names it. `dir`, `baseDir`, `removeOnDestroy`, `scrubEnv` and `passEnv` work as in `localProcessSandbox`.
