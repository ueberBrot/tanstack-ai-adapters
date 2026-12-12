# @ueberbrot/tanstack-ai-sandbox-native

Run coding agents such as Claude Code in a native sandbox on your own Mac, as a [TanStack AI](https://tanstack.com/ai) sandbox provider. `seatbeltSandbox()` runs every command under macOS Seatbelt (`/usr/bin/sandbox-exec`). You need no Docker, no VM and no cloud account.

> [!WARNING]
> This package is still in development and not on npm yet. Until 1.0, a new minor version such as 0.2.0 can contain breaking changes. The [releases](https://github.com/ueberBrot/tanstack-ai-adapters/releases) list them.

This is a community package. It is not affiliated with TanStack or Anthropic.

## Install

```bash
pnpm add @tanstack/ai @tanstack/ai-sandbox @ueberbrot/tanstack-ai-sandbox-native
```

## Usage

This example also needs `@tanstack/ai-claude-code` and a logged-in `claude` CLI.

```ts
import { chat } from "@tanstack/ai";
import { claudeCodeText } from "@tanstack/ai-claude-code";
import { defineSandbox, withSandbox } from "@tanstack/ai-sandbox";
import {
  seatbeltSandbox,
  withSeatbeltBridge,
} from "@ueberbrot/tanstack-ai-sandbox-native/seatbelt";

const sandbox = defineSandbox({
  id: "my-project",
  provider: seatbeltSandbox({
    dir: "~/code/my-project",
    network: { allow: ["api.anthropic.com", "registry.npmjs.org"] },
    passEnv: ["USER"],
  }),
  workspace: { source: { type: "none" } },
});

const result = await chat({
  adapter: claudeCodeText("claude-sonnet-5-5", { authMode: "host" }),
  messages: [{ role: "user", content: "Run the tests and fix what fails." }],
  middleware: [withSandbox(sandbox), withSeatbeltBridge],
  stream: false,
  threadId: "my-project",
});
```

`withSeatbeltBridge` lets the agent call your TanStack tools. Claude Code and Codex reach them through a tool bridge that TanStack starts on `127.0.0.1`, and the sandbox opens that bridge only for the run that started it. Without the middleware, the bridge stays closed to the sandbox: the agent cannot call your tools, and Claude Code cannot ask your `policy` for approval.

Commands get their own home folder, so Claude Code starts with a fresh `~/.claude` in it. It finds your macOS login in the Keychain. Codex runs need `sandboxMode: "danger-full-access"`, because Codex cannot start its own Seatbelt sandbox inside this one, and `network.allow` for `chatgpt.com`, `auth.openai.com` and `api.openai.com`. Tools that read settings from `~`, such as git, do not see yours. Point them at your files through the sandbox's `env`, for example `GIT_CONFIG_GLOBAL`.

## Options

All options are optional. A path is absolute or starts with `~/`.

| Option | What it does |
| --- | --- |
| `dir` | The host folder behind the workspace, as in `localProcessSandbox`. Commands run and write in it. Without it, each sandbox gets a new folder in `baseDir`. |
| `baseDir` | The folder in which each sandbox gets its own folder, as in `localProcessSandbox`. Defaults to the system temp folder. |
| `removeOnDestroy` | Whether `destroy()` removes the workspace folder, as in `localProcessSandbox`. Defaults to `true` without `dir` and `false` with it. |
| `scrubEnv` | Environment variables that no command gets, as in `localProcessSandbox`. The same as `secrets.deny.env`. |
| `network.allow` | The hosts that commands may reach: `api.github.com`, `*.example.com` (all subdomains, not `example.com` itself) or an IP address. Ports are not part of an entry. Nothing is allowed by default. |
| `passEnv` | Host environment variables that commands get. Commands always get `PATH`, `LANG` and `LC_ALL`, and no other host variable unless you list it. |
| `secrets.deny.env` | Environment variables that never reach a command, even when `passEnv`, the sandbox's `env` or a command's `env` sets them. |
| `secrets.deny.files` | Files and folders that commands can neither read nor change. They add to the defaults: `~/.ssh`, `~/.aws`, `~/.azure`, `~/.config/gcloud`, `~/.config/gh`, `~/.docker`, `~/.git-credentials`, `~/.gnupg`, `~/.kube` and `~/.netrc`. |
| `filesystem.allowWrite` | More folders and files that commands may write. |

An invalid option, or one the provider does not know, throws a `TypeError` that names it. `dir`, `baseDir`, `removeOnDestroy`, `scrubEnv` and `passEnv` work as in `localProcessSandbox`. `sandbox.fs.watch` reports file events as there, so TanStack's `watchWorkspace` gets native events.

## What `create()` takes from TanStack

The provider takes the `SandboxCreateInput` that `withSandbox()` passes:

- `policy.capabilities.network: "deny"` (or a `policy.default` of `"deny"` without a network rule) gives the sandbox no network at all: no proxy channel, no proxy variables, and a profile without any network rule. `"allow"` and `"ask"` keep the allow-list; the harness adapter asks.
- `policy.capabilities.fileWrite: "deny"` makes the workspace read-only for commands. The temp folder stays writable, and TanStack's own setup still writes through `sandbox.fs`.
- `policy.commands` is enforced by the harness adapter, as with `localProcessSandbox`, not by the provider.
- `id`, `env`, `signal` and `workspace.root` are honored. TanStack itself sets up `workspace.source`, `setup` and `secrets` through the handle.

Durable runs write their journals from inside the sandbox to `/tmp/tanstack-runs`, TanStack's default for `durability.journal`. Add that folder to `filesystem.allowWrite` when you use them. It is not writable by default because every sandbox on the machine shares it: a command could then append to another sandbox's journal, including a false end of run, and so change what that sandbox's client sees.

## What the sandbox protects

- **Writes.** Commands can write only to the workspace, the sandbox's own home and temp folders (`HOME`, `TMPDIR`, also `CLAUDE_CODE_TMPDIR`) and `filesystem.allowWrite`.
- **Your home folder.** `HOME` is a folder of the sandbox that `destroy()` removes, as in a container. A host login that TanStack lends to a run, such as Codex's `~/.codex/auth.json`, is copied into it and removed after the run. A refreshed token is copied back to your file. Its `Library/Keychains` links to yours, so a CLI can read its Keychain login.
- **Secret files.** Commands cannot read, change or rename the denied files and folders.
- **Network.** Commands can connect only to a proxy in your process. The proxy forwards a request only to a host on the allow-list, and refuses private and loopback addresses unless the allow-list names the address itself. Every sandbox has its own channel into the proxy, so a command cannot borrow another sandbox's allow-list. Commands get `HTTP_PROXY`, `HTTPS_PROXY`, the lowercase forms and `NODE_USE_ENV_PROXY=1`, so `curl`, `git` and Node's `fetch` use it.
- **Host tool bridges.** With `withSeatbeltBridge`, the tool bridge that a run starts on `127.0.0.1` opens for the sandbox of that run: its commands may connect to the bridge's port, through the proxy or directly, until the bridge closes. Every other loopback port stays closed, and so does the bridge for other sandboxes. Only the bridge that the middleware starts for a run counts, so a command cannot open a port, and a bridge that TanStack's default provisioner starts stays closed.
- **Environment.** Commands get only the variables above, never a denied one.
- **Leftover processes.** Each command leads its own process group. When the command exits, the rest of its group is stopped. `destroy()` stops every group, then closes the sandbox's proxy channel. Calling `destroy()` again returns the same result.
- **Host file access.** `sandbox.fs` refuses paths outside the workspace and the sandbox's home, also through a symbolic link that a command created.

A command takes about 12 ms (median of 25 runs of `true` on an Apple Silicon Mac). Most of it is `sandbox-exec` itself.

## What it does not protect

- **Reads.** Commands can read every file except the denied ones, including other projects and other sandboxes' workspaces. List every secret file in `secrets.deny.files`.
- **Allowed hosts.** A command can send anything it can read to an allowed host. Allow only the hosts the agent needs.
- **Your workspace.** A command can change everything in it, including `.git/hooks` and other files that your own tools run later.
- **Processes that leave their group.** A command that starts a process with `setsid` escapes the group stop. It still has no network after `destroy()`, and it still cannot write outside the sandbox's folders.
- **Other tools than HTTP.** There is no SOCKS proxy, so `git` over SSH does not work. Use HTTPS.
- **The macOS temp folder.** Programs that ignore `TMPDIR` and write to the per-user temp folder, such as `mktemp` without a template, fail.
- **Masked secrets.** A secret can only be withheld for now. A later release adds `secrets.mask`, which lets the proxy put a real token into requests to the hosts that may receive it.

## Platforms

- **macOS only, for now.** On any other system `seatbeltSandbox()` throws `NativeSandboxUnavailableError` with a `reason`. On Linux the message points to `bubblewrapSandbox()`, which a later release adds under `@ueberbrot/tanstack-ai-sandbox-native/bubblewrap`. `create()` rejects with the same error when `/usr/bin/sandbox-exec` is missing.
- **Node.js and Bun.** The provider and its proxy run in your process on both.

## Credits

The system rules of the Seatbelt profile (processes, Mach services, IPC, sysctl, devices), the rule that keeps denied folders from being renamed, and the wildcard rule of the allow-list follow [`@anthropic-ai/sandbox-runtime`](https://github.com/anthropics/sandbox-runtime) (Apache-2.0).
