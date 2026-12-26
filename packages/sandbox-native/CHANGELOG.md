# @ueberbrot/tanstack-ai-sandbox-native

## 0.1.0

### Minor Changes

- [#16](https://github.com/ueberBrot/tanstack-ai-adapters/pull/16) [`b63320b`](https://github.com/ueberBrot/tanstack-ai-adapters/commit/b63320b8edc68341b643858222295be969156259) - First release. `seatbeltSandbox()` from `@ueberbrot/tanstack-ai-sandbox-native/seatbelt` runs TanStack AI sandbox commands, such as Claude Code, under macOS Seatbelt. `bubblewrapSandbox()` from `@ueberbrot/tanstack-ai-sandbox-native/bubblewrap` runs them in bubblewrap on Linux. Both take the same options, except `keychain` and `trustd`, which only macOS has.

  - Commands write only to the workspace and their own home and temp folders, and cannot read `~/.ssh`, `~/.aws` and other secret files.
  - A host login that TanStack lends to a run, such as Codex's, goes into the sandbox's own home, never over your file.
  - Commands reach the network only through a proxy in your process that forwards requests to the allowed hosts: the model hosts of the harness adapter that creates the sandbox, and those of `network.allow`, which takes a list or `"all"` for every public host.
  - `network.onBlocked` tells your app which request was blocked and why. A command can read the blocked hosts of its own sandbox.
  - With the `withSeatbeltBridge` or `withBubblewrapBridge` middleware, a sandbox reaches the TanStack tool bridge of its run through its proxy, and no other loopback port.
  - On macOS, commands cannot use your login Keychain unless you set `keychain: true`.
  - `sandbox.fs` runs every call in its own small sandbox, so a command cannot redirect it with a symbolic link.
  - Commands get only the host environment variables you pass, never a denied one.
  - `destroy()` stops every process group a sandbox started. On macOS, a process that leaves its group with `setsid()` can outlive it, without network. On Linux, every process ends with its command.
  - `dir`, `baseDir`, `removeOnDestroy`, `scrubEnv`, `passEnv`, `sandbox.fs.watch` and resuming or destroying a sandbox by its folder after a restart work as in `localProcessSandbox`.
  - Optional parts of TanStack's sandbox interface, each off by default:
    - `logger` sends the provider's warnings to your own log. `network.reportBlocked: true` also shows each blocked host as a `sandbox.network.blocked` event in the chat stream.
    - `publishPorts` with `handle.ports.connect()` opens a server that runs in the sandbox, such as a dev server, from your computer.
    - `fork: true` copies a sandbox with `handle.fork()`. `snapshots: true` saves it with `handle.snapshot()` and brings it back with `provider.restoreSnapshot()`.
  - When the host cannot run the sandbox, `create()` rejects with a `NativeSandboxUnavailableError` that names the cause and, when there is one, the command that fixes it.
  - The package works in Node.js 22.19 or newer and in Bun, on macOS and on Linux with bubblewrap.
