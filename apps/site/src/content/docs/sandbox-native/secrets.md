---
title: Secrets and logins
description: Hide files and variables from commands, and give the agent its login.
---

Commands can read most files on your computer. Hide the files that they must not see, and pass only the variables that they need.

## Hide files

Commands can neither read nor change these files and folders:

`~/.ssh`, `~/.aws`, `~/.azure`, `~/.config/gcloud`, `~/.config/gh`, `~/.docker`, `~/.git-credentials`, `~/.gnupg`, `~/.kube`, `~/.netrc` and, on macOS, `~/Library/Keychains`.

Add your own to this list:

```ts
seatbeltSandbox({
  secrets: {
    deny: { files: ["~/code/other/.env", "~/Documents/private"] },
  },
});
```

The `.env` files of your projects are not on the list. List each one that commands must not read.

## Pass variables

Commands always get `PATH`, `LANG` and `LC_ALL`. They get no other variable of your computer, unless you list it:

```ts
seatbeltSandbox({ passEnv: ["USER", "CLAUDE_CODE_OAUTH_TOKEN"] });
```

`secrets.deny.env` keeps a variable out, even when another setting passes it on.

:::caution[On macOS, commands can read the environment and the arguments of your other programs]
This includes your app. `secrets.deny.env` does not stop it, and no Seatbelt rule can. Start your app without secrets in its environment or its arguments. For example, read them from a file that is in `secrets.deny.files`.
:::

## Give the agent its login

Commands have their own home folder and cannot use your login Keychain. So the agent needs its login from the environment, as in a container.

- **Claude Code** takes `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`, or `ANTHROPIC_API_KEY`. The adapter passes the API key on with its default `authMode: "api-key"`.
- **Codex** can use your login. TanStack copies `~/.codex/auth.json` into the sandbox for the run and removes it afterwards. A new token comes back to your file.

A command can read a login that you pass, and it can send it to an allowed host. Give a token only the rights that it needs.

## Use your tool settings

Tools such as git do not see the settings in your home folder. Point them to your files with the `env` of the sandbox, for example with `GIT_CONFIG_GLOBAL`.

## Open the Keychain on macOS

`keychain: true` lets commands use your login Keychain. They can then read every entry that a command line tool can read without asking you, including the logins of `gh` and `git`. Use a token in the environment instead when you can.
