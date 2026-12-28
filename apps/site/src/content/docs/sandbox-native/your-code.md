---
title: Clone or real folder
description: Choose how the agent gets your code.
---

The agent can work in a clone of your repository or directly in your project folder.

|  | Clone | Real folder |
| --- | --- | --- |
| How you choose it | Leave out `dir` | Set `dir` |
| Where the agent writes | In a new folder | In your project |
| How you get the work | As commits | The files change at once |
| Use it for | Work that you do not trust | Work that you watch and review |

## Clone

This is the default. Each sandbox gets a new folder, and TanStack clones your repository into it:

```ts
const sandbox = defineSandbox({
  id: "my-project",
  provider: seatbeltSandbox(),
  workspace: { source: { type: "git", url } },
});
```

The agent never writes your repository. Bring its commits back with `git fetch` or a pull request. Commits never carry Git hooks, `.git/config` or ignored files, so you see every change in the diff.

:::caution[Do not run git in the folder of the sandbox]
The Git hooks and the Git settings there come from the agent. They would run outside the sandbox.
:::

## Real folder

With `dir`, commands work in your project folder:

```ts
seatbeltSandbox({ dir: "~/code/my-project" });
```

The agent can change every file there. Some of these files run later on your computer, outside the sandbox. Examples are Git hooks, `.git/config`, the scripts in `package.json` and a `Makefile`. `git diff` does not show changes in `.git` or in ignored folders such as `.husky/_`.

Review the changes before you commit, push or build.

## Keep paths read-only

List the files and folders that the agent must not change:

```ts
seatbeltSandbox({
  dir: "~/code/my-project",
  filesystem: {
    denyWrite: [".envrc", ".vscode", ".husky", ".github/workflows"],
  },
});
```

There is no built-in list, and no list is complete, because your code itself also runs outside the sandbox.

## Allow more folders

`filesystem.allowWrite` lists more files and folders that commands may write:

```ts
seatbeltSandbox({
  dir: "~/code/my-project",
  filesystem: { allowWrite: ["~/code/shared-assets"] },
});
```

Do not allow `~/Library` on macOS or `~/.config` on Linux. A command could add a program there that starts at your next login.
