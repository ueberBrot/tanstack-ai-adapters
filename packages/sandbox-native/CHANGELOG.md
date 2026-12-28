# @ueberbrot/tanstack-ai-sandbox-native

## 0.1.0

### Minor Changes

- [#16](https://github.com/ueberBrot/tanstack-ai-adapters/pull/16) [`b63320b`](https://github.com/ueberBrot/tanstack-ai-adapters/commit/b63320b8edc68341b643858222295be969156259) - First release. This package is a sandbox provider for TanStack AI. It runs coding agents such as Claude Code in a native sandbox on your own computer, without Docker, a virtual machine or a cloud account.

  - `seatbeltSandbox()` runs commands under Seatbelt on macOS.
  - `bubblewrapSandbox()` runs commands in bubblewrap on Linux. Install bubblewrap first.
  - By default, commands can write only to the workspace and to the home and temp folders of the sandbox. They can read your other files, except a list of secret files and folders such as `~/.ssh` and `~/.aws`. You can add to this list.
  - Commands can connect only to the model hosts of the agent (Claude Code, Codex or Grok Build) and to the hosts that you allow.
  - You can turn on forks, snapshots, access to servers in the sandbox, and events for blocked requests.

  The [documentation](https://ueberbrot.github.io/tanstack-ai-adapters/) describes the options and [what the sandbox does not protect](https://ueberbrot.github.io/tanstack-ai-adapters/sandbox-native/limits/).
