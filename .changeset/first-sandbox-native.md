---
"@ueberbrot/tanstack-ai-sandbox-native": minor
---

First release. `seatbeltSandbox()` from `@ueberbrot/tanstack-ai-sandbox-native/seatbelt` runs TanStack AI sandbox commands, such as Claude Code, under macOS Seatbelt.

- Commands write only to the workspace and their own home and temp folders, and cannot read `~/.ssh`, `~/.aws` and other secret files.
- A host login that TanStack lends to a run, such as Codex's, goes into the sandbox's own home, never over your file.
- Commands reach the network only through a proxy in your process that forwards requests to the allowed hosts.
- With the `withSeatbeltBridge` middleware, a sandbox reaches the TanStack tool bridge of its run, and no other loopback port.
- Commands get only the host environment variables you pass, never a denied one.
- `destroy()` stops every process a sandbox started.
- `dir`, `baseDir`, `removeOnDestroy`, `scrubEnv`, `passEnv` and `sandbox.fs.watch` work as in `localProcessSandbox`.
- The package works in Node.js and Bun, on macOS.
