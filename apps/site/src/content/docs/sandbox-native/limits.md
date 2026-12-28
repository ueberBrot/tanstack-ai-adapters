---
title: Limits
description: What the sandbox does not protect.
---

A sandbox on your own computer cannot separate everything. These are the limits that matter most. The README has [the complete list](https://github.com/ueberBrot/tanstack-ai-adapters/blob/main/packages/sandbox-native/README.md#what-it-does-not-protect).

## On both systems

**Commands read most files.** They can read every file that is not on the list of secret files, including other projects and their `.env` files. Add your secret files to [`secrets.deny.files`](/tanstack-ai-adapters/sandbox-native/secrets/#hide-files).

**Allowed hosts can receive your data.** A command can send everything that it can read to an allowed host and to the model hosts. The proxy checks only the name of the host. When many sites share one address, a command can reach another site through an allowed one.

**Your project folder is open with `dir`.** A command can change Git hooks, scripts and other files that you run later. See [Clone or real folder](/tanstack-ai-adapters/sandbox-native/your-code/#real-folder).

**Commands can read the secrets that you pass.** This includes the login of the agent.

**Your other programs can let a command out.** When a program such as Docker has its socket in `dir` or in an `allowWrite` folder, a command can sometimes talk to it. Keep such sockets outside these folders.

**Some folders start programs.** A command that may write `~/Library` on macOS or `~/.config` on Linux can add a program that starts at your next login.

## macOS

**Commands can read the environment and the arguments of your other programs**, including your app. See [Secrets and logins](/tanstack-ai-adapters/sandbox-native/secrets/#pass-variables).

**A process can outlive the sandbox.** A process that leaves its group survives `destroy()`. It keeps its rights to read and write files. Its way to the network closes, unless you set `network.allowLocalBinding`, `publishPorts` or `trustd`. But the process can still connect to the old port of the proxy on your computer. Your app keeps that port until the provider has destroyed 64 more sandboxes or your app ends. After that, another program can use the port, and the process can reach it.

**Commands can read the workspaces of other sandboxes.**

**A rule can miss a file that a command opens by a second path.** Write normal paths in `secrets.deny.files` and `denyWrite`, not paths through `/.vol` or `/.nofollow`.

**Some programs ignore `TMPDIR`** and write into the temp folder of your user. They fail. An example is `mktemp` without a template.

## Linux

**Rules apply to what exists when a command starts.** When you add a secret file, a protected file, a socket or another sandbox while a command runs, that command can use it. The next command cannot. The same holds for a new drive, such as a USB stick: the running command can write to it. Think of this with long commands.

**Commands can read the keys of the kernel** that your app has in its session. [Linux](/tanstack-ai-adapters/sandbox-native/linux/#start-with-empty-keys) shows how to start without them.

**Commands can use your named pipes,** when your user may open them. Put such a pipe into `secrets.deny.files`.

**Virtual machines have one more way out.** When your computer is a virtual machine or runs some, a command can connect to vsock services, even with a closed network. [Linux](/tanstack-ai-adapters/sandbox-native/linux/#close-vsock) shows how to close this.
