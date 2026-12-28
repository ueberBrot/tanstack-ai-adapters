---
title: Clone or real folder
description: Choose how the agent gets your code.
---

The agent can work in a clone of your repository or directly in your project folder.

|  | Clone | Real folder |
| --- | --- | --- |
| How you choose it | Leave out `dir`, name the repository | Set `dir` |
| Where the agent writes | In a new folder | In your project |
| How you get the work | As commits | The files change at once |
| Use it for | Work that you do not trust | Work that you watch and review |

## Clone

Without `dir`, each sandbox gets a new, empty folder. With a source of the type `"git"`, TanStack clones your repository into it. Allow the host of the repository:

```ts
const sandbox = defineSandbox({
  id: "my-project",
  provider: seatbeltSandbox({ network: { allow: hosts.github } }),
  workspace: {
    source: { type: "git", url: "https://github.com/you/my-project.git" },
  },
});
```

The agent never writes to your repository. Ask it to commit its work. The clone is in the folder `workspace` of the sandbox. The folder of the sandbox is in `baseDir`, which is the system temp folder by default. Set `baseDir` to find it easily, and get the commits into your own repository:

```bash
git fetch ~/sandboxes/tanstack-sandbox-…/workspace HEAD
```

Commits never carry `.git/hooks`, `.git/config` or files that git does not track. The diff shows every other change. Review it, including the hooks and scripts that your repository tracks.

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
    denyWrite: [".envrc", ".vscode", ".husky", ".github"],
  },
});
```

On macOS, name a folder that exists. When `.github` is missing, the entry `.github/workflows` does not stop a command from making both. The entry `.github` does.

There is no built-in list, and no list is complete, because your code itself also runs outside the sandbox.

## Allow more folders

`filesystem.allowWrite` lists more files and folders that commands may write:

```ts
seatbeltSandbox({
  dir: "~/code/my-project",
  filesystem: { allowWrite: ["~/code/shared-assets"] },
});
```

As with `dir`, review the files there that you run later.

Do not allow `~/Library` on macOS or `~/.config` on Linux. A command could add a program there that starts at your next login.
