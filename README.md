# TanStack AI adapters

Community adapters for [TanStack AI](https://tanstack.com/ai). Each adapter is its own npm package in `packages/`.

| Package | What it does |
| --- | --- |
| [`@ueberbrot/tanstack-ai-isolate-agentos`](packages/isolate-agentos/README.md) | Runs TanStack AI Code Mode programs in a local agentOS VM. Not released yet; work is paused. |
| [`@ueberbrot/tanstack-ai-sandbox-native`](packages/sandbox-native/README.md) | Runs coding agents such as Claude Code in a native sandbox on macOS and Linux. |

## Development

```bash
vp install
vp check
vp test
vp run verify
```

`.node-version` sets Node.js 26.15.1, the version CI uses; fnm and other version managers read it.

[`AGENTS.md`](AGENTS.md) lists the project rules.
