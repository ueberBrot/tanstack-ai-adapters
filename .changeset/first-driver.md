---
"@ueberbrot/tanstack-ai-isolate-agentos": minor
---

First release. TanStack AI Code Mode programs can now run in a local agentOS VM with files, a shell and Python.

- `createAgentOsCodeMode` sets up Code Mode and tells the model what the VM can do.
- `createAgentOsIsolateDriver` gives you only the driver, for your own `createCodeMode` call.
- Every program gets a new VM. Internet access is off until you allow it.
- The package works in Node.js and Bun, on macOS and on Linux with glibc.
