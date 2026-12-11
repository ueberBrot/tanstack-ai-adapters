---
"@ueberbrot/tanstack-ai-sandbox-native": minor
---

First release. `seatbeltSandbox()` from `@ueberbrot/tanstack-ai-sandbox-native/seatbelt` runs TanStack AI sandbox commands, such as Claude Code, under macOS Seatbelt.

- Commands write only to the workspace and their own temp folder, and cannot read `~/.ssh`, `~/.aws` and other secret files.
- Commands reach the network only through a proxy in your process that forwards requests to the allowed hosts.
- Commands get only the host environment variables you pass, never a denied one.
- `destroy()` stops every process a sandbox started.
- The package works in Node.js and Bun, on macOS.
