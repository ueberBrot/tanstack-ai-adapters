# @ueberbrot/tanstack-ai-sandbox-native

Run coding agents in a sandbox on your own computer. This package is a sandbox provider for [TanStack AI](https://tanstack.com/ai). Claude Code, Codex and Grok Build run their commands in Seatbelt, the sandbox of macOS, and in [bubblewrap](https://github.com/containers/bubblewrap) on Linux. You need no Docker, no virtual machine and no cloud account.

[Documentation](https://ueberbrot.github.io/tanstack-ai-adapters/) · [Options](https://ueberbrot.github.io/tanstack-ai-adapters/sandbox-native/options/) · [Limits](https://ueberbrot.github.io/tanstack-ai-adapters/sandbox-native/limits/) · [Releases](https://github.com/ueberBrot/tanstack-ai-adapters/releases)

## Install

```bash
pnpm add @tanstack/ai @tanstack/ai-sandbox @ueberbrot/tanstack-ai-sandbox-native
```

You need Node.js 22.19 or newer, or Bun. With Yarn, also add `effect` and `@effect/platform-node-shared`.

On macOS, you have nothing else to install. On Linux, install bubblewrap, for example with `sudo apt-get install bubblewrap`. Ubuntu 24.04 and Docker containers need [one more step](https://ueberbrot.github.io/tanstack-ai-adapters/sandbox-native/install/).

## Quick start

This example lets Claude Code fix the tests of a project.

1. Install the `claude` CLI.
2. Add its TanStack adapter with `pnpm add @tanstack/ai-claude-code`.
3. Run `claude setup-token` and put the token into the environment variable `CLAUDE_CODE_OAUTH_TOKEN`.
4. Run this code:

```ts
import { chat } from "@tanstack/ai";
import { claudeCodeText } from "@tanstack/ai-claude-code";
import { defineSandbox, withSandbox } from "@tanstack/ai-sandbox";
import {
  hosts,
  seatbeltSandbox,
  withSeatbeltBridge,
} from "@ueberbrot/tanstack-ai-sandbox-native/seatbelt";

const sandbox = defineSandbox({
  id: "my-project",
  provider: seatbeltSandbox({
    // The agent works in this folder and can change every file in it.
    dir: "~/code/my-project",
    // The model hosts of Claude Code are open already. This adds npm.
    network: { allow: hosts.npm },
    // Of your environment variables, commands get only these, PATH, LANG and LC_ALL.
    passEnv: ["USER", "CLAUDE_CODE_OAUTH_TOKEN"],
  }),
  workspace: { source: { type: "none" } },
});

const result = await chat({
  adapter: claudeCodeText("claude-sonnet-5-5", { authMode: "host" }),
  messages: [{ role: "user", content: "Fix the failing tests." }],
  // The bridge lets the agent call your TanStack tools.
  middleware: [withSandbox(sandbox), withSeatbeltBridge],
  stream: false,
  threadId: "my-project",
});
```

On Linux, import `bubblewrapSandbox` and `withBubblewrapBridge` from `@ueberbrot/tanstack-ai-sandbox-native/bubblewrap`. They take the same options, except `keychain` and `trustd`, which only macOS has. Both modules load on both systems, so [one app can support both](https://ueberbrot.github.io/tanstack-ai-adapters/sandbox-native/first-run/#support-both-systems).

## What a command may do

|  | By default | Change it with |
| --- | --- | --- |
| Write files | Only in the workspace (your `dir`, or a new folder without it) and in the sandbox's own home and temp folders | `dir`, `filesystem.allowWrite`, `filesystem.denyWrite` |
| Read files | Everything except a list of secret files and folders, such as `~/.ssh` and `~/.aws` | `secrets.deny.files` |
| Use the network | Only the model hosts of the agent | `network.allow` |
| Read environment variables | Only the ones that you pass, `PATH`, `LANG`, `LC_ALL` and those that the sandbox sets | `passEnv` |

You can also turn on these features:

- [`publishPorts`](https://ueberbrot.github.io/tanstack-ai-adapters/sandbox-native/ports/) lets you open a server of the sandbox in your browser.
- [`fork` and `snapshots`](https://ueberbrot.github.io/tanstack-ai-adapters/sandbox-native/copies/) copy a sandbox, or save it and restore it later.
- [`network.onBlocked` and `network.reportBlocked`](https://ueberbrot.github.io/tanstack-ai-adapters/sandbox-native/network/#see-what-was-blocked) tell your app or your chat which hosts were blocked.

## Know the limits

The sandbox does not protect everything:

- A command can read the `.env` files of your other projects, unless you add them to `secrets.deny.files`.
- A command can send everything that it can read to a host that you allow, and to the model hosts of the agent.
- With `dir`, a command can change files that you run later, such as Git hooks and `package.json` scripts. Review them, or [let the agent work in a clone](https://ueberbrot.github.io/tanstack-ai-adapters/sandbox-native/your-code/).
- On macOS, a command can read the environment variables of your other programs, including your app.

Read [all limits](https://ueberbrot.github.io/tanstack-ai-adapters/sandbox-native/limits/) before you give an agent work that you do not trust.

## Versions

Until version 1.0, a new minor version such as 0.2.0 can contain breaking changes. The [releases](https://github.com/ueberBrot/tanstack-ai-adapters/releases) list them.

The tests run on macOS, Debian 13, and Ubuntu 24.04 and 26.04. Runs with the real Claude Code and Codex were tested on macOS only.

## Help

Report a bug or ask a question in the [issues](https://github.com/ueberBrot/tanstack-ai-adapters/issues).

## Credits

Parts of the Seatbelt profile and the wildcard rule of the host list follow [`@anthropic-ai/sandbox-runtime`](https://github.com/anthropics/sandbox-runtime) (Apache-2.0).

This is a community package. It is not affiliated with TanStack or Anthropic. The license is [ISC](LICENSE).
