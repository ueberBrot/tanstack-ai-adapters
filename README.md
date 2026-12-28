# TanStack AI Adapters

Community adapters for [TanStack AI](https://tanstack.com/ai). They run coding agents and the code that a model writes on your own computer, without a cloud account.

[Documentation](https://ueberbrot.github.io/tanstack-ai-adapters/) · [Releases](https://github.com/ueberBrot/tanstack-ai-adapters/releases) · [Issues](https://github.com/ueberBrot/tanstack-ai-adapters/issues)

## Packages

This repository holds several npm packages. Install only the one that you need.

| Package | What it does | Status |
| --- | --- | --- |
| [`@ueberbrot/tanstack-ai-sandbox-native`](packages/sandbox-native/README.md) | Runs Claude Code, Codex and other coding agents in a sandbox: Seatbelt on macOS, bubblewrap on Linux | Ready to use |
| [`@ueberbrot/tanstack-ai-isolate-agentos`](packages/isolate-agentos/README.md) | Runs the programs of TanStack AI Code Mode in a local agentOS VM | Not released yet |

## Quick start

```bash
pnpm add @tanstack/ai @tanstack/ai-sandbox @ueberbrot/tanstack-ai-sandbox-native
```

Give the sandbox to `chat()` as middleware. The agent then runs its commands in it:

```ts
import { defineSandbox, withSandbox } from "@tanstack/ai-sandbox";
import {
  hosts,
  seatbeltSandbox,
  withSeatbeltBridge,
} from "@ueberbrot/tanstack-ai-sandbox-native/seatbelt";

const sandbox = defineSandbox({
  id: "my-project",
  provider: seatbeltSandbox({
    dir: "~/code/my-project",
    network: { allow: hosts.npm },
  }),
  workspace: { source: { type: "none" } },
});

const middleware = [withSandbox(sandbox), withSeatbeltBridge];
```

[Your first run](https://ueberbrot.github.io/tanstack-ai-adapters/sandbox-native/first-run/) shows the complete example with the login of Claude Code, for macOS and for Linux.

Before you use it, read [what the sandbox does not protect](https://ueberbrot.github.io/tanstack-ai-adapters/sandbox-native/limits/).

## Contribute

[`CONTRIBUTING.md`](CONTRIBUTING.md) shows how to set up the repository and run the tests.

This is a community project. It is not affiliated with TanStack. The license is [ISC](LICENSE).
