# @ueberbrot/tanstack-ai-sandbox-native

Run coding agents such as Claude Code in a native sandbox on your own Mac, as a [TanStack AI](https://tanstack.com/ai) sandbox provider. `seatbeltSandbox()` runs every command under macOS Seatbelt (`/usr/bin/sandbox-exec`). You need no Docker, no VM and no cloud account.

> [!WARNING]
> This package is still in development and not on npm yet. Until 1.0, a new minor version such as 0.2.0 can contain breaking changes. The [releases](https://github.com/ueberBrot/tanstack-ai-adapters/releases) list them.

This is a community package. It is not affiliated with TanStack or Anthropic.

## Install

```bash
pnpm add @tanstack/ai @tanstack/ai-sandbox @ueberbrot/tanstack-ai-sandbox-native
```

The package uses [Effect](https://effect.website) 4 as a peer dependency. You do not need to add it: npm, pnpm and Bun install it with the package. Yarn does not, so there also add `effect` and `@effect/platform-node-shared`. An app that already uses Effect 4.2.1 or newer keeps its one copy.

## Usage

This example also needs `@tanstack/ai-claude-code`, the `claude` CLI and a token from `claude setup-token` in `CLAUDE_CODE_OAUTH_TOKEN`.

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
    passEnv: ["USER", "CLAUDE_CODE_OAUTH_TOKEN"],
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

`withSeatbeltBridge` lets the agent call your TanStack tools. Claude Code and Codex reach them through a tool bridge that TanStack starts on `127.0.0.1`. The sandbox's proxy forwards requests to that bridge only for the run that started it, and only until the bridge closes. With `network.allowLocalBinding`, commands of every sandbox can also connect to it directly, see [What the sandbox protects](#what-the-sandbox-protects). Without the middleware, the bridge stays closed to the sandbox: the agent cannot call your tools, and Claude Code cannot ask your `policy` for approval.

Commands get their own home folder, so Claude Code starts with a fresh `~/.claude` in it. Commands cannot use your login Keychain, so Claude Code needs its login from the environment, as in a container: `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`, or `ANTHROPIC_API_KEY`, which the adapter passes on with its default `authMode: "api-key"`. Codex runs need `sandboxMode: "danger-full-access"`, because Codex cannot start its own Seatbelt sandbox inside this one, and `network.allow` for `chatgpt.com`, `auth.openai.com` and `api.openai.com`. Tools that read settings from `~`, such as git, do not see yours. Point them at your files through the sandbox's `env`, for example `GIT_CONFIG_GLOBAL`.

## Your code: clone or direct mount

The sandbox can get your code in two ways, as in [Docker Sandboxes](https://docs.docker.com/ai/sandboxes/security/workspace/).

**Clone (the default, and the safe mode).** Without `dir`, each sandbox gets a new folder of its own, and TanStack clones your repository into it, for example with `workspace: { source: { type: "git", url } }`. The agent never writes your repository. Its work comes back only as commits, which never carry `.git/hooks`, `.git/config` or ignored files, and every change to a tracked file shows up in the diff. Bring the commits in with `git fetch` or a pull request. Do not run git inside the sandbox's folder on your Mac: its hooks and config came from the agent and would run there. Prefer this mode for untrusted work.

**Direct mount (`dir`).** With `dir`, commands work in your real folder. The agent can change any file there, including `.git/hooks`, `.git/config` and ignored hook folders such as `.husky/_` or `.vite-hooks/_`, which `git diff` does not show. Your tools run these files later, outside the sandbox. Review them before you commit, push or build. The same holds for the `filesystem.allowWrite` entries. List the paths that must stay read-only in `filesystem.denyWrite`, for example:

```ts
seatbeltSandbox({
  dir: "~/code/my-project",
  filesystem: {
    denyWrite: [".envrc", ".vscode", ".husky", ".github/workflows"],
  },
});
```

The provider has no built-in list. No list of such files is complete: `package.json` scripts, a `Makefile` and the code itself also run on your Mac.

## Options

All options are optional. A path is absolute or starts with `~/`.

| Option | What it does |
| --- | --- |
| `dir` | The host folder behind the workspace, as in `localProcessSandbox`. Commands run and write in it. Without it, each sandbox gets a new folder in `baseDir`. |
| `baseDir` | The folder in which each sandbox gets its own folder, as in `localProcessSandbox`. Defaults to the system temp folder. It may be a symbolic link only in a folder that your process cannot write, such as `/tmp`, and must lead to the same folder for the provider's whole life. With `dir` and `removeOnDestroy: true`, it must lie outside `dir`, because `destroy()` would remove the sandbox's folder with `dir`. Otherwise `create()` fails. |
| `removeOnDestroy` | Whether `destroy()` removes the workspace folder, as in `localProcessSandbox`. Defaults to `true` without `dir` and `false` with it. |
| `scrubEnv` | Environment variables that no command gets, as in `localProcessSandbox`. The same as `secrets.deny.env`. |
| `network.allow` | The hosts that commands may reach: `api.github.com`, `*.example.com` (all subdomains, not `example.com` itself) or an IP address. Ports are not part of an entry. Nothing is allowed by default. |
| `network.allowLocalBinding` | Lets commands listen on TCP ports and connect straight to any port of your Mac, so a test suite can start its own server and call it. Defaults to `false`, because a command's server may then be reachable from your network, and commands could reach every service of your Mac and the proxy channels of other sandboxes, whose allow-lists then apply. See the warning below. Commands talk to loopback directly (`NO_PROXY` names it). It has no effect when the policy denies network. |
| `passEnv` | Host environment variables that commands get. Commands always get `PATH`, `LANG` and `LC_ALL`, and no other host variable unless you list it. |
| `secrets.deny.env` | Environment variables that are never in a command's environment, even when `passEnv`, the sandbox's `env` or a command's `env` sets them. A command can still read them from the environment of your process, see [What it does not protect](#what-it-does-not-protect). |
| `secrets.deny.files` | Files and folders that commands can neither read nor change. They add to the defaults: `~/.ssh`, `~/.aws`, `~/.azure`, `~/.config/gcloud`, `~/.config/gh`, `~/.docker`, `~/.git-credentials`, `~/.gnupg`, `~/.kube`, `~/.netrc` and, unless `keychain` is `true`, `~/Library/Keychains`. |
| `filesystem.allowWrite` | More folders and files that commands may write. Commands cannot put a symbolic link in place of an entry, and cannot create, remove or rename a folder above it. The provider resolves each entry once, following links and `..` as macOS does, and grants the folder it reaches. It drops an entry that the sandbox reaches through its workspace, home or temp folder or through another entry, also when a link there points outside: a command could point that link elsewhere for a later sandbox. List the target of such a link instead. The folders above it stay free, so `npm ci` can still remove `node_modules` when an entry lies inside it. |
| `filesystem.denyWrite` | Files and folders that commands and `sandbox.fs` may not write in `dir` and in the `filesystem.allowWrite` entries, also when the policy denies file writes. They can neither create, change, remove, rename, link nor change extended attributes of them, nor remove or rename a folder above them or `dir` or the `filesystem.allowWrite` entry they lie in. An entry is a path. An absolute or `~/` path applies as given. Any other path applies only in `dir` and in each `filesystem.allowWrite` entry. Its last name may hold `*` for any part of that name, as in `.github/workflows/*.yml`, so every folder above a match is a path that the provider keeps in place. `*` never matches `/`. It is refused in a folder name, because a command could make a folder of a new name and move it into place, and so is `?`. Paths ignore case, as macOS does, also on a case-sensitive volume. |
| `keychain` | Lets commands use your login Keychain. Defaults to `false`. See the warning below. |

> [!WARNING]
> With `network.allowLocalBinding: true`, a command's server may be reachable from your network. Seatbelt cannot limit a listener to loopback: its address filter knows only "this Mac", so a command can listen on every interface, also on `0.0.0.0` and on your Wi-Fi address, and other machines can connect unless a firewall stops them. Treat the option as an open port into the sandbox. A command can also connect to every port of your Mac, on loopback and on its other addresses: your local databases and dev servers, the tool bridges of other runs, and the proxy channel of every other sandbox in your process, which forwards to the hosts on that sandbox's allow-list. It can listen on a port before a program on your Mac that expects it, such as the login callback of a CLI. A process that outlives `destroy()` keeps all of this. Without it, a test server can still listen on a unix socket in the sandbox's home or temp folder, or in its workspace without `dir`.

> [!WARNING]
> With `keychain: true`, every command can ask macOS for any item in your login Keychain that a command line tool may read without a prompt. That includes the logins that `gh`, `git` or Claude Code keep there, not only the login of the agent you run. Use a token in the environment instead when you can.

An invalid option, or one the provider does not know, throws a `TypeError` that names it. `dir`, `baseDir`, `removeOnDestroy`, `scrubEnv` and `passEnv` work as in `localProcessSandbox`. `sandbox.fs.watch` reports file events as there, so TanStack's `watchWorkspace` gets native events.

## What `create()` takes from TanStack

The provider takes the `SandboxCreateInput` that `withSandbox()` passes:

- `policy.capabilities.network: "deny"` (or a `policy.default` of `"deny"` without a network rule) gives the sandbox no network at all: no proxy channel, no proxy variables, and a profile without any network rule other than unix sockets in the sandbox's own folders. `"allow"` and `"ask"` keep the allow-list; the harness adapter asks.
- `policy.capabilities.fileWrite: "deny"` makes the workspace read-only for commands. The temp folder stays writable, and TanStack's own setup still writes through `sandbox.fs`, except the `filesystem.denyWrite` paths.
- `policy.commands` is enforced by the harness adapter, as with `localProcessSandbox`, not by the provider.
- `env`, `signal` and `workspace.root` are honored. TanStack itself sets up `workspace.source`, `setup` and `secrets` through the handle.
- `id` names one sandbox. `create()` with the `id` of a live sandbox destroys that sandbox first. TanStack does this when an instance record is older than `lifecycle.snapshotMaxAge`. When that `destroy()` fails, `create()` rejects, and the next `create()` with the `id` tries again.
- The calls of one provider on one sandbox run one at a time, in the order you make them: `create()` with its `id`, `resume()`, `destroy()` and `handle.destroy()`. Two providers with the same `baseDir` do not wait for each other, so do not call both on one sandbox at the same time. `handle.destroy()` acts only while the provider holds that handle: from `create()` or `resume()` until a `destroy()` removed the sandbox's folders, or a later `resume()` or `create()` took its place. Once a `destroy()` removed the folders, it resolves. After a later `resume()` or `create()` took its place, it returns the result of the handle's earlier `destroy()`, so it never closes a handle that a later `resume()` returned. A signal that aborts while a call waits stops it before it does anything. A `destroy()` that has started runs to its end, and then rejects with the abort.

As in `localProcessSandbox`, the handle's `id` is the sandbox's folder. `resume({ id })` and `destroy({ id })` also work in a new process, for example after a restart. They act only on a folder directly in `baseDir` whose name starts with `tanstack-seatbelt-`, and a resumed sandbox keeps the network and file write policy of its `create()`. The provider keeps that policy in the extended attribute `tanstack-seatbelt.record` of the sandbox's folder, which no command of any provider can write, also when its `filesystem.allowWrite` holds that folder. The record also says whether the workspace is a new folder or `dir`, which folders the workspace and the sandbox's folder are (device, inode and birth time), and `removeOnDestroy`. `resume()` and `destroy()` go by the record, not by the provider's options. When the provider's `dir` or `removeOnDestroy` differs from the record, or the user replaced the workspace folder, `resume()` resolves with `null` and `destroy()` removes only what lies in the sandbox's folder, never `dir`. When the sandbox's folder is not the one the record names, for example a copy, both leave it alone. `resume()` refuses a sandbox whose workspace, home or temp folder is no longer a folder, for example a symbolic link. On a volume without extended attributes, such as exFAT, macOS keeps them in a `._` file that commands could write, so `resume()` refuses every sandbox there.

Durable runs write their journals from inside the sandbox to `/tmp/tanstack-runs`, TanStack's default for `durability.journal`. Add that folder to `filesystem.allowWrite` when you use them. It is not writable by default because every sandbox on the machine shares it: a command could then append to another sandbox's journal, including a false end of run, and so change what that sandbox's client sees.

## What the sandbox protects

- **Writes.** Commands can write only to the workspace, the sandbox's own home and temp folders (`HOME`, `TMPDIR`, also `CLAUDE_CODE_TMPDIR` and `XDG_RUNTIME_DIR`, where pnpm keeps its store locks) and `filesystem.allowWrite`. Inside a `filesystem.allowWrite` entry, a command cannot write a folder named like a sandbox folder (`tanstack-seatbelt-` and six letters or digits) at any depth, nor anything in it, other than its own workspace, home and temp folder. So it cannot write another sandbox of any provider whose `baseDir` lies in the entry, and cannot write its own workspace when the policy denies file writes. An entry that is itself named like a sandbox folder, or lies inside one, stays writable.
- **Your home folder.** `HOME` is a folder of the sandbox that `destroy()` removes, as in a container. A host login that TanStack lends to a run, such as Codex's `~/.codex/auth.json`, is copied into it and removed after the run. A refreshed token is copied back to your file.
- **Your Keychain.** Unless you set `keychain: true`, commands cannot read your login Keychain: `~/Library/Keychains` is on the deny list, the sandbox's home has no link to it, and the profile denies the `com.apple.securityd.xpc` service. `security` still runs, but its list of keychains holds only `/Library/Keychains/System.keychain`. So `security find-generic-password` searches only that file and finds no item of your login Keychain. Commands can still reach `com.apple.SecurityServer`, which TLS clients such as Codex use to load the system's root certificates.
- **Secret files.** Commands cannot read, change or rename the denied files and folders.
- **Network.** Commands can connect only to a proxy in your process, and to unix sockets in the sandbox's home and temp folders and in its workspace without `dir`, so a command can serve and call its own server on such a socket. They cannot connect to a unix socket where it lies in `dir` or a `filesystem.allowWrite` entry. This stops a direct connect only, see [What it does not protect](#what-it-does-not-protect). `network.allowLocalBinding` also opens every port of your Mac and lets commands listen on every interface, see the warning above. The proxy forwards a request only to a host on the allow-list, and refuses private and loopback addresses unless the allow-list names the address itself. Every sandbox has its own channel into the proxy, so a command cannot borrow another sandbox's allow-list, unless `network.allowLocalBinding` lets it connect to that channel directly. After `destroy()`, the provider keeps the port of the sandbox's channel bound and closes every connection to it at once, for the last 64 sandboxes of the provider that were destroyed. Meanwhile no later channel and no other listener in your process can take the port, so a process that outlives `destroy()` reaches nothing on it. With `network.allowLocalBinding`, that process can still connect straight to every port of your Mac. This costs one file descriptor per kept port, 64 at most per provider, and does not keep your process alive. Commands may connect to the proxy's IPv4 address only, so a listener on the IPv6 loopback address with the same port is out of their reach. The proxy never connects to a port of its own channels, or of another sandbox's tool bridge, even when the allow-list names a loopback address. This holds across all providers in your process. Commands get `HTTP_PROXY`, `HTTPS_PROXY`, the lowercase forms and `NODE_USE_ENV_PROXY=1`, so `curl`, `git` and Node's `fetch` use it.
- **Host tool bridges.** With `withSeatbeltBridge`, the tool bridge that a run starts on `127.0.0.1` opens for the sandbox of that run: the proxy forwards its commands' requests to the bridge's port until the bridge closes. Without `network.allowLocalBinding`, commands cannot connect to the port directly, so a command that outlives the bridge has no way to it, and every other loopback port stays closed, and so does the bridge for other sandboxes. With it, every command can connect to every bridge. Only the bridge that the middleware starts for a run counts, so a command cannot open a port. A bridge that TanStack's default provisioner starts stays closed, unless the allow-list names a loopback address such as `127.0.0.1`: then the proxy forwards to every loopback port that is not a channel or a bridge of this middleware, that bridge included. Such a bridge still asks for its bearer token, which TanStack gives only to the run that started it.
- **Environment.** Commands get only the variables above, never a denied one. They get no proxy variable (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY` in any case, or `NODE_USE_ENV_PROXY`) from `passEnv` or `env`: the sandbox sets its own, or none without network.
- **Leftover processes.** Each command leads its own process group. When the command exits, the rest of its group is stopped. `destroy()` stops every group, then closes the sandbox's proxy channel. Calling `destroy()` again returns the same result. A process that leaves its group is the exception, see below.
- **Host file access.** `sandbox.fs` refuses paths outside the workspace and the sandbox's home. Each call runs as a small command under its own Seatbelt profile, which may write only the sandbox's workspace, home and temp folders, never a `filesystem.denyWrite` path, and read only them and the system files. So the kernel checks the path that the call really opens, also when a command swaps a folder for a symbolic link during the call. The provider sets up and removes the sandbox's folders the same way, under a profile that may write only them, so `create()`, `resume()` and `destroy()` never follow a link that a command planted. Commands cannot remove or rename the workspace, home and temp folders, the sandbox's own folder, or any folder above them or above a `filesystem.allowWrite` entry. They also cannot create such a folder when it is missing. So a command that may write a folder above one of these paths cannot move it away and put a folder of links in its place. `fs.watch` watches the whole workspace or home folder and reports only the events under the path, so a link in the path cannot point the watch at another folder.

A command takes about 15 ms (median of 25 runs of `true` on an Apple Silicon Mac), and a `sandbox.fs` call 10 to 17 ms (median of 25 calls of each method). `create()`, `resume()` and `destroy()` each run one more such command for the folders. Most of it is `sandbox-exec` itself.

## What it does not protect

- **Reads.** Commands can read every file except the denied ones, including other projects and other sandboxes' workspaces. List every secret file in `secrets.deny.files`.
- **The environment of your processes.** A command can read the arguments and the environment of every process of your user, including the process that runs the provider, through `sysctl` with `KERN_PROCARGS2`. No Seatbelt rule stops this without stopping every command. `secrets.deny.env` keeps a variable out of a command's environment, not out of its reach. Start your process without the secrets that commands must not see in its environment, for example by reading them from a file in `secrets.deny.files`.
- **Allowed hosts.** A command can send anything it can read to an allowed host. Allow only the hosts the agent needs.
- **Unix sockets of your programs in `dir` or a `filesystem.allowWrite` entry.** A command can reach a program of your Mac that listens on a unix socket there, such as Docker or a process manager like Overmind that runs commands outside the sandbox on request. Seatbelt checks the socket's path only when a command connects, so the command moves the socket, or its folder, to its temp folder and connects there. Keep such sockets outside `dir` and the `filesystem.allowWrite` entries.
- **Your folder with `dir`.** A command can change every file there that `filesystem.denyWrite` does not name, including `.git/hooks`, `.git/config` and other files that your own tools run later. See [Your code: clone or direct mount](#your-code-clone-or-direct-mount).
- **A folder on the way to a `filesystem.denyWrite` entry that does not exist yet.** A command cannot rename an existing folder above an entry, but where the folder is missing, it can move a prepared folder into its place, for example `.github` with a `workflows` folder inside for the entry `.github/workflows`. Name the folder itself, here `.github`, when that matters.
- **Processes that leave their group.** A process that calls `setsid()`, for example through Perl or Node's `spawn()` with `detached: true`, escapes the group stop and survives `destroy()`. macOS offers no way to find the processes of one Seatbelt sandbox without native code, so the provider cannot stop it. Such a process keeps the rights of its profile. It can read every file that is not denied, write the workspace when that stays (`dir`, or `removeOnDestroy: false`), write the `filesystem.allowWrite` folders, and use the Keychain with `keychain: true`. Without `network.allowLocalBinding`, it has no network: `destroy()` closes its proxy channel, and its profile allows no other connection. With it, the process keeps its listeners and its direct connections to every port of your Mac. The port of that channel stays bound in your process until 64 more sandboxes of the same provider are destroyed, so no other listener can take it meanwhile. After that, or after your process exits, a later channel or another program may listen on the same loopback port, and the process can connect to it.
- **Links that are already there.** The provider resolves `dir` and each `filesystem.allowWrite` entry when it creates a sandbox, and keeps in place the folders on the path as written and as resolved. If that path passes through a symbolic link that points to another link, a command that may write the folder of the second link can point the entry elsewhere for a later sandbox. List the resolved path instead.
- **Other providers' paths.** A provider keeps in place only the paths of its own sandboxes. When `filesystem.allowWrite` of one provider holds the `dir` or a `filesystem.allowWrite` entry of another provider, a command of the first can move a folder above that path. Give each provider a `dir` and `filesystem.allowWrite` outside the others' `filesystem.allowWrite`.
- **Case in paths.** Seatbelt compares the paths in a profile without regard to case, also on a case-sensitive volume. There, a `filesystem.allowWrite` entry also grants a folder whose path differs from it only in case, and the provider drops an entry that differs from the workspace only in case, so the policy's file write deny still holds.
- **launchd's list of services.** Commands can read the services that launchd runs, for example with `launchctl print system`. A Seatbelt profile cannot deny this: `launchctl` talks to launchd over the bootstrap port, not over a Mach lookup that a profile controls.
- **Other tools than HTTP.** There is no SOCKS proxy, so `git` over SSH does not work. Use HTTPS.
- **The macOS temp folder.** Programs that ignore `TMPDIR` and write to the per-user temp folder, such as `mktemp` without a template, fail.
- **Masked secrets.** A secret can only be withheld for now. A later release adds `secrets.mask`, which lets the proxy put a real token into requests to the hosts that may receive it.

## Platforms

- **macOS only, for now.** On any other system `seatbeltSandbox()` throws `NativeSandboxUnavailableError` with a `reason`. On Linux the message points to `bubblewrapSandbox()`, which a later release adds under `@ueberbrot/tanstack-ai-sandbox-native/bubblewrap`. `create()` rejects with the same error when `/usr/bin/sandbox-exec` is missing.
- **Node.js and Bun.** The provider and its proxy run in your process on both.

## Credits

The system rules of the Seatbelt profile (processes, Mach services, IPC, sysctl, devices), the rule that keeps denied folders from being renamed, and the wildcard rule of the allow-list follow [`@anthropic-ai/sandbox-runtime`](https://github.com/anthropics/sandbox-runtime) (Apache-2.0).
