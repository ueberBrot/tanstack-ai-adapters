# Contributing

## Set up

You need [Vite+](https://viteplus.dev/guide/). It installs the right versions of Node.js and pnpm.

```bash
vp install
```

`.node-version` names the Node.js version that CI uses.

## Check your change

```bash
vp check --fix
vp run verify
```

`vp check --fix` formats and lints the code and checks the types. `vp run verify` runs everything that a pull request must pass on your system: the checks, the specs, the tests, the build, fallow and semguard.

To work on the website, run `vp run dev` in `apps/site`.

## Add a changeset

When your change matters to the users of a package, add a changeset. It becomes the release notes.

```bash
vp run changeset
```

GitHub publishes the packages. Do not publish from your computer.

## Project rules

[`AGENTS.md`](AGENTS.md) lists the project rules. semguard checks some of them before each commit, before each push and in CI. The check before a commit reads your working tree, so it also sees files that you did not stage.

Claude Code and Codex also run semguard after each turn. When a turn breaks a rule, the agent must fix it before it finishes. Codex runs these hooks only in a folder that you trust, and in a linked worktree it reads them from the main checkout. Set `SEMGUARD_BIN` to use another semguard.
