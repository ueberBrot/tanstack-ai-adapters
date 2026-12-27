---
"@ueberbrot/tanstack-ai-sandbox-native": minor
---

First release. This package is a sandbox provider for TanStack AI. It runs coding agents such as Claude Code in a native sandbox on your own computer, without Docker, a virtual machine or a cloud account.

- `seatbeltSandbox()` runs commands under Seatbelt on macOS.
- `bubblewrapSandbox()` runs commands in bubblewrap on Linux.
- By default, commands can write only to the workspace and to the home and temp folders of the sandbox. They cannot read `~/.ssh`, `~/.aws` and other secret files.
- Commands can connect only to the model hosts of the agent (Claude Code, Codex or Grok Build) and to the hosts that you allow.
- You can turn on forks, snapshots, access to servers in the sandbox, and events for blocked requests.

The [README](https://github.com/ueberBrot/tanstack-ai-adapters/tree/main/packages/sandbox-native#readme) describes the options and what the sandbox does not protect.
