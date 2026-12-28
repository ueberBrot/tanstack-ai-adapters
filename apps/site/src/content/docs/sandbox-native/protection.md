---
title: What it protects
description: What the sandbox stops, and which part of the system does it.
---

macOS and Linux enforce the file rules themselves. The network rules come from a proxy in your app, and the system gives commands no other way out.

|  | Without an option |
| --- | --- |
| **Write files** | Only in the workspace and in the sandbox's own home and temp folders |
| **Read files** | Everything except a list of secret files and folders |
| **Network** | Only the model hosts of the agent |
| **Environment variables** | Only the ones that you pass, `PATH`, `LANG`, `LC_ALL` and those that the sandbox sets |

Read this page together with [the limits](/tanstack-ai-adapters/sandbox-native/limits/).

## Files

Commands get their own home folder, and `destroy()` removes it. They cannot change your real home folder. They can read it, except [the secret files](/tanstack-ai-adapters/sandbox-native/secrets/#hide-files).

`sandbox.fs` has the same borders. It refuses paths outside the workspace and the home folder of the sandbox. The system checks the path that a call really opens, so a symbolic link cannot lead it out.

## Network

Every sandbox has its own way into the proxy, so a command cannot use the list of another sandbox. The proxy refuses the addresses of your computer and private addresses, also when a public name leads to one. It allows such an address only when your list names it.

`network.allowLocalBinding`, `publishPorts` and `trustd` open more on macOS. Each page says what.

## Keychain

On macOS, commands cannot read your login Keychain, unless you set `keychain: true`.

## Processes

When a command ends, the provider also stops the processes that it started. On macOS, a process can escape this. See [Limits](/tanstack-ai-adapters/sandbox-native/limits/#macos).

On Linux, a command sees only its own processes.

## How fast it is

|           | macOS       | Linux with Node.js | Linux with Bun |
| --------- | ----------- | ------------------ | -------------- |
| A command | about 15 ms | about 30 ms        | about 18 ms    |

These are medians of 25 runs of `true`, on one Apple Silicon Mac and in a Debian 13 container on the same Mac.
