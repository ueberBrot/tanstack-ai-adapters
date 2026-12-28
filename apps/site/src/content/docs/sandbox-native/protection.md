---
title: What it protects
description: What the sandbox stops, and which part of the system does it.
---

macOS and Linux enforce the file rules. A proxy in your app applies the network rules. The system closes the other ways to the network, with a few exceptions. [The limits](/tanstack-ai-adapters/sandbox-native/limits/) name them, so read both pages together.

These rules apply when you set no options:

|  | By default |
| --- | --- |
| **Write files** | Only in the workspace and in the sandbox's own home and temp folders |
| **Read files** | Everything except a list of secret files and folders |
| **Network** | Only the model hosts of the agent, through the proxy |
| **Environment variables** | Only the ones that you pass, `PATH`, `LANG`, `LC_ALL` and those that the sandbox sets |

On macOS, a command can also read the environment of your app and of your other programs. [Secrets and logins](/tanstack-ai-adapters/sandbox-native/secrets/#pass-variables) shows what you can do.

## Files

Commands get their own home folder, and `destroy()` removes it. They cannot change your real home folder, except in `dir` and in the folders of `filesystem.allowWrite`. They can read it, except [the secret files](/tanstack-ai-adapters/sandbox-native/secrets/#hide-files).

`sandbox.fs` has the same limits. It refuses paths outside the workspace and the home folder of the sandbox. The system checks the path that a call really opens, so a symbolic link cannot lead it out.

## Network

The proxy compares the name of the host with your list. It does not look into HTTPS. Every sandbox has its own way into the proxy and its own list. The proxy refuses the addresses of your computer and private addresses, even when a public name points to one. It allows such an address only when your list names it. The tool bridge of the run is the one exception.

On macOS, three options open more. With [`network.allowLocalBinding`](/tanstack-ai-adapters/sandbox-native/network/#run-tests-that-start-a-server), a command can also use the list of another sandbox. See also [`publishPorts`](/tanstack-ai-adapters/sandbox-native/ports/) and [`trustd`](/tanstack-ai-adapters/sandbox-native/options/#only-on-macos).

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
