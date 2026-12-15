---
"@ueberbrot/tanstack-ai-sandbox-native": minor
---

First release. `seatbeltSandbox()` from `@ueberbrot/tanstack-ai-sandbox-native/seatbelt` runs TanStack AI sandbox commands, such as Claude Code, under macOS Seatbelt.

- Commands write only to the workspace and their own home and temp folders, and cannot read `~/.ssh`, `~/.aws` and other secret files.
- A host login that TanStack lends to a run, such as Codex's, goes into the sandbox's own home, never over your file.
- Commands reach the network only through a proxy in your process that forwards requests to the allowed hosts.
- With the `withSeatbeltBridge` middleware, a sandbox reaches the TanStack tool bridge of its run through its proxy, and no other loopback port.
- Commands cannot use your login Keychain unless you set `keychain: true`.
- `sandbox.fs` runs every call under its own Seatbelt profile, so a command cannot redirect it with a symbolic link.
- Commands get only the host environment variables you pass, never a denied one.
- `destroy()` stops every process group a sandbox started. A process that leaves its group with `setsid()` can outlive it, without network.
- `dir`, `baseDir`, `removeOnDestroy`, `scrubEnv`, `passEnv`, `sandbox.fs.watch` and resuming or destroying a sandbox by its folder after a restart work as in `localProcessSandbox`.
- The package works in Node.js and Bun, on macOS.
