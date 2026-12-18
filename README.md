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

semguard checks the project's rules before each commit and each push of `HEAD` (`.vite-hooks/`), and in CI. Like semguard's own Git hooks, the commit check reads the working tree, so unstaged and untracked work counts too. Claude Code (`.claude/settings.json`) and Codex (`.codex/hooks.json`) also run it each turn: when a turn adds a violation, the agent must fix it before it finishes. Codex runs project hooks only in a folder you trust, and in a linked worktree it reads them from the main checkout. Both agents get semguard's MCP server (`.mcp.json`, `.codex/config.toml`). `SEMGUARD_BIN` points all of them at another semguard.

[`AGENTS.md`](AGENTS.md) lists the project rules.
