---
title: Options
description: All options of seatbeltSandbox() and bubblewrapSandbox().
---

`seatbeltSandbox()` and `bubblewrapSandbox()` take the same options, except `keychain` and `trustd`. All options are optional. A path is absolute or starts with `~/`. Only `filesystem.denyWrite` also takes relative paths.

An option that is not valid throws a `TypeError` that names it.

## Folders

| Option | What it does |
| --- | --- |
| `dir` | The project folder in which commands work. Without it, each sandbox gets a new folder. |
| `baseDir` | Where the folders of the sandboxes are. The default is the system temp folder. |
| `removeOnDestroy` | Whether `destroy()` removes the workspace. The default is `true` without `dir` and `false` with it. |
| `filesystem.allowWrite` | More files and folders that commands may write. |
| `filesystem.denyWrite` | Files and folders in `dir` and in `allowWrite` that stay read-only. A relative path applies in each of these folders. |

The last part of a relative `denyWrite` path can contain `*`, as in `.github/workflows/*.yml`. On Linux, commands can then make no new file in that folder, and a `*` directly in `dir`, such as `.env*`, is not allowed. Name the files instead.

See [Clone or real folder](/tanstack-ai-adapters/sandbox-native/your-code/).

## Network

| Option | What it does |
| --- | --- |
| `network.allow` | The hosts that commands can reach, or `"all"`. The default is only the model hosts of the agent. |
| `network.onBlocked` | A function that gets refused requests. |
| `network.reportBlocked` | Sends refused requests into the chat stream. It needs the bridge middleware. The default is `false`. |
| `network.allowLocalBinding` | Lets commands call their own server on `127.0.0.1`. On macOS, it opens every port of your Mac to commands. The default is `false`. |
| `publishPorts` | Ports of the sandbox that you can open from your computer. The default is none. |

See [Network access](/tanstack-ai-adapters/sandbox-native/network/) and [Open a server](/tanstack-ai-adapters/sandbox-native/ports/).

## Secrets

| Option | What it does |
| --- | --- |
| `passEnv` | Environment variables of your computer that commands get. |
| `secrets.deny.env` | Environment variables that commands never get. |
| `secrets.deny.files` | Files and folders that commands can neither read nor change. They add to the built-in list. |
| `scrubEnv` | Another name for `secrets.deny.env`. `localProcessSandbox` uses this name. |

See [Secrets and logins](/tanstack-ai-adapters/sandbox-native/secrets/).

## Copies

| Option | What it does |
| --- | --- |
| `fork` | Turns on `fork()`. The default is `false`. |
| `snapshots` | Turns on snapshots. It works only without `dir`. The default is `false`. |

See [Forks and snapshots](/tanstack-ai-adapters/sandbox-native/copies/).

## Only on macOS

| Option | What it does |
| --- | --- |
| `keychain` | Lets commands use your login Keychain. The default is `false`. |
| `trustd` | Lets commands check certificates with `trustd`, a service of macOS. The default is `false`. |

Most tools work without `trustd`, for example Codex, `gh`, `git`, `uv` and `cargo`. A program that needs it fails with `OSStatus -26276`.

:::caution[With trustd, a command can send data to every host]
macOS loads the addresses that a certificate names, outside the sandbox and its proxy. A command can make a certificate with any address.
:::

## Warnings

| Option | What it does |
| --- | --- |
| `logger` | An object with a `warn(message, meta)` function that gets the warnings of the provider. Without it, they go to the console. |

The README has [every detail of each option](https://github.com/ueberBrot/tanstack-ai-adapters/blob/main/packages/sandbox-native/README.md#options).
