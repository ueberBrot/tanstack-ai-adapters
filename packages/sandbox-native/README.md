# @ueberbrot/tanstack-ai-sandbox-native

Run coding agents such as Claude Code in a native sandbox on your own computer, as a [TanStack AI](https://tanstack.com/ai) sandbox provider. You need no Docker, no VM and no cloud account.

| System | Provider | How it runs a command |
| --- | --- | --- |
| macOS | `seatbeltSandbox()` from `@ueberbrot/tanstack-ai-sandbox-native/seatbelt` | Under Seatbelt, with `/usr/bin/sandbox-exec` |
| Linux | `bubblewrapSandbox()` from `@ueberbrot/tanstack-ai-sandbox-native/bubblewrap` | In [bubblewrap](https://github.com/containers/bubblewrap), with `/usr/bin/bwrap` |

Both take the same options, except `keychain` and `trustd`, which only macOS has. Where the systems differ, this page says so.

> [!WARNING]
> This package is new. Until 1.0, a new minor version such as 0.2.0 can contain breaking changes. The [releases](https://github.com/ueberBrot/tanstack-ai-adapters/releases) list them.

This is a community package. It is not affiliated with TanStack or Anthropic.

## Install

```bash
pnpm add @tanstack/ai @tanstack/ai-sandbox @ueberbrot/tanstack-ai-sandbox-native
```

The package uses [Effect](https://effect.website) 4 as a peer dependency. You do not need to add it: npm, pnpm and Bun install it with the package. Yarn does not, so there also add `effect` and `@effect/platform-node-shared`. An app that already uses Effect 4.2.1 or newer keeps its one copy.

The package needs Node.js 22.19 or newer, or Bun. Its tests run on Node.js 24 and 26 and on Bun 1.4.

macOS needs nothing else. Linux needs bubblewrap:

| Distribution | Command | Tested |
| --- | --- | --- |
| Debian 13, Ubuntu 24.04 and 26.04 | `sudo apt-get update && sudo apt-get install -y bubblewrap` | Yes |
| Fedora, RHEL, CentOS | `sudo dnf install -y bubblewrap` | No |
| Arch | `sudo pacman -S --noconfirm bubblewrap` | No |
| Alpine | `sudo apk add bubblewrap` | No |
| openSUSE | `sudo zypper install -y bubblewrap` | No |

NixOS does not work, because it has no `/usr/bin/bwrap`.

When the host cannot run the sandbox, `create()` rejects with a `NativeSandboxUnavailableError`. Its `reason` names the cause, and its `fixCommand` is the shell command that fixes the host, when there is one. Two kinds of host need more than the package:

- **Ubuntu 24.04.** AppArmor there lets no program make user namespaces without a profile. Load the profile that Ubuntu ships for bubblewrap. Ubuntu 26.04 loads it by itself. The CI of this package runs this command:

  ```bash
  sudo apt-get update && sudo apt-get install -y bubblewrap apparmor-profiles
  sudo cp /usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/
  sudo apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict
  ```

  This profile lets no command in the sandbox make namespaces of its own, so a tool that brings its own bubblewrap sandbox fails there. If you need such a tool, write this profile to `/etc/apparmor.d/bwrap` instead and load it with `apparmor_parser -r`. It lets every program use bubblewrap to make namespaces, which is what Ubuntu wants to stop. It is not tested.

  ```text
  abi <abi/4.0>,
  include <tunables/global>
  profile bwrap /usr/bin/bwrap flags=(unconfined) {
    userns,
  }
  ```

- **Docker containers.** A default container lets bubblewrap make no namespaces. Start it with `--init --security-opt seccomp=unconfined --security-opt apparmor=unconfined --security-opt systempaths=unconfined`. The `--security-opt` options weaken the container. Without `--init`, or another first process that collects ended processes, every command leaves a zombie process.

Some kernels, such as Arch's `linux-hardened`, stop user namespaces with a setting. There, run `sudo sysctl -w kernel.unprivileged_userns_clone=1`. This is not tested.

## Usage

This example also needs `@tanstack/ai-claude-code`, the `claude` CLI and a token from `claude setup-token` in `CLAUDE_CODE_OAUTH_TOKEN`.

```ts
import { chat } from "@tanstack/ai";
import { claudeCodeText } from "@tanstack/ai-claude-code";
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

The sandbox allows the model hosts of Claude Code by itself, because the Claude Code adapter creates it. `network.allow` adds the npm registry for the tests. See [Network access](#network-access).

On Linux, use `bubblewrapSandbox` and `withBubblewrapBridge` from `@ueberbrot/tanstack-ai-sandbox-native/bubblewrap` in the same places. Both modules load on both systems, so one app can choose:

```ts
const onMac = process.platform === "darwin";
const provider = onMac ? seatbeltSandbox(options) : bubblewrapSandbox(options);
const bridge = onMac ? withSeatbeltBridge : withBubblewrapBridge;
```

The bridge middleware lets the agent call your TanStack tools. Claude Code and Codex reach them through a tool bridge that TanStack starts on `127.0.0.1`. The sandbox's proxy forwards requests to that bridge only for the run that started it, and only until the bridge closes. On macOS with `network.allowLocalBinding`, commands of every sandbox can also connect to it directly, see [What the sandbox protects](#what-the-sandbox-protects). Without the middleware, the bridge stays closed to the sandbox: the agent cannot call your tools, and Claude Code cannot ask your `policy` for approval.

Commands get their own home folder, so Claude Code starts with a fresh `~/.claude` in it. Commands cannot use your login Keychain either, so Claude Code needs its login from the environment, as in a container: `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`, or `ANTHROPIC_API_KEY`, which the adapter passes on with its default `authMode: "api-key"`. Codex runs need `sandboxMode: "danger-full-access"`, because Codex cannot start its own sandbox inside this one. Tools that read settings from `~`, such as git, do not see yours. Point them at your files through the sandbox's `env`, for example `GIT_CONFIG_GLOBAL`. Runs with the real Claude Code and Codex were tested on macOS only.

## Network access

Commands reach the network only through a proxy in your process. It forwards a request when one of these allows the host:

- **The harness adapter.** A sandbox allows the model hosts of the adapter that creates it, so the agent works without an entry. The provider knows Claude Code, Codex and Grok Build. For any other adapter, such as OpenCode, list the model hosts yourself.
- **`network.allow` with a list.** `hosts` has lists for common tools: `claudeCode`, `codex`, `github`, `grokBuild` and `npm`. Combine them with your own entries, for example `allow: [...hosts.npm, ...hosts.github, "*.example.com"]`.
- **`network.allow: "all"`.** It allows every public host on every port. It never allows an address of your own computer, or a private, link-local or cloud metadata address, also not through a name that resolves to one.

When you call `resume()` for a sandbox with network access, use the same `network.allow`, `network.allowLocalBinding`, `publishPorts` and, on macOS, `trustd` settings as at creation. The order of hosts and ports and duplicates do not matter. With a different policy, `resume()` returns `null`. It also does for a record of an older version without network settings. A record that only lacks `publishPorts` counts as one without published ports. You can still call `destroy()` by ID. Before downgrading, destroy sandboxes created with this version. Older versions cannot read the new network records or reliably protect those folders on Linux.

A sandbox keeps the model hosts of the adapter that created it, also after `resume()`. When a thread changes its adapter and keeps its sandbox, list the hosts of the second adapter in `network.allow`. When you create a sandbox before the run with `ensure()`, pass it the `adapterName`, or list the hosts.

The proxy serves at most 512 connections of a sandbox at once, and closes every further one at once. A connection that is open on both sides may stay quiet for as long as it likes. When one side has ended it, the proxy closes it once nothing more has arrived for 5 to 10 minutes. It waits longer while the client still has to read what arrived. When the proxy stops a quiet connection or an upload, both sides see a normal end, so a protocol without lengths cannot tell that something is missing.

When a server takes no more bytes for 5 minutes, the proxy stops the upload to it. A request without an answer then gets status 504. An answer that already runs goes on, until nothing more has arrived for 5 to 10 minutes.

To close the network, set `policy: { capabilities: { network: "deny" } }`. Then commands reach nothing, the model host included.

A command whose request was blocked gets status 403 and the reason. It can also ask for the last 20 blocked hosts of its own sandbox:

```bash
curl -s http://tanstack-sandbox.internal/blocked
```

The bridge middleware tells the agent about this command in a short system prompt, and asks it to tell you which host was blocked and why. With `systemPromptMode: "replace"`, Claude Code gets this text in place of its own prompt when a run has no system prompt, so give such a run one. Your app learns the same through `network.onBlocked`:

```ts
seatbeltSandbox({
  network: {
    onBlocked: ({ sandboxId, host, port, reason }) => {
      console.warn(
        `${sandboxId}: ${host}, port ${port}, was blocked: ${reason}`
      );
    },
  },
});
```

To show blocked hosts in your chat UI, set `network.reportBlocked: true`. The bridge middleware then sends each blocked request into the stream of the run, as a `CUSTOM` event with the name `sandbox.network.blocked`. Its value is a `BlockedRequest`, the same object that `network.onBlocked` gets. Both modules export the type.

```ts
import { chat, type StreamChunk } from "@tanstack/ai";

const stream: AsyncIterable<StreamChunk> = chat({
  // the adapter, the messages and the thread ID
  middleware: [withSandbox(sandbox), withSeatbeltBridge],
});

for await (const chunk of stream) {
  if (chunk.type === "CUSTOM" && chunk.name === "sandbox.network.blocked") {
    console.log(chunk.value); // { sandboxId, host, port, reason }
  }
}
```

A run gets these events from the start of the bridge middleware until the run ends. These are the limits:

- Without the bridge middleware, the option does nothing.
- Runs that use one sandbox at the same time each get the events of the whole sandbox. A subagent with `subagents.sandbox: "inherit"` is such a run: its events also pass through the parent's stream, there with a `subagentRunId`, so the parent's stream shows each request twice.
- Put a middleware that drops or changes these events after the bridge middleware. Before it, the provider cannot count the dropped events as read, and stops at the limit below.
- While the adapter sends nothing and no tool runs, TanStack AI holds an event back until the adapter's next chunk.
- While 1,000 events of a run wait for the reader of its stream, the provider skips further events for that run. `network.onBlocked` still gets these requests.
- Requests that the workspace setup of `withSandbox()` makes give no event, because the setup ends before the bridge middleware starts. `network.onBlocked` gets them.

## Open a server of the sandbox

List a port in `publishPorts` to reach a server in the sandbox from your computer, as in `dockerSandbox`. `ports.connect()` returns its address, for example to show the preview of a dev server:

```ts
const provider = seatbeltSandbox({
  dir: "~/code/my-project",
  publishPorts: [5173],
});

const handle = await provider.create({});

await handle.process.spawn("npm run dev -- --host 127.0.0.1 --port 5173");

const { url } = await handle.ports.connect(5173);
```

`url` is `http://127.0.0.1:` and the port on your computer. `connect()` does not wait for the server: it also resolves when nothing listens on the port yet, so try the request again until the server answers. HTTP, WebSockets and every other protocol over TCP work. `connect()` rejects for a port that you did not list, after `destroy()`, and when the policy denies network. Without `publishPorts` it throws, and `capabilities.ports` is `false`.

The page comes from the agent, so treat it like a website that you do not trust. A browser also sends it the cookies of your other servers on `127.0.0.1`, because cookies do not tell ports apart.

The systems differ in how they open the port:

- **macOS.** The sandbox has no network of its own, so the port on your computer is the same port, and it opens when the server does. Commands may listen on it and connect to it, and on no other port.
  - Let the server listen on `127.0.0.1`, as above. Some dev servers listen only on `::1` by default, and `url` does not reach them there. A server on `0.0.0.0` is open to your network unless a firewall stops it, because Seatbelt cannot limit a listener to loopback.
  - Give each sandbox its own ports. Two servers cannot share one, and `url` leads to whichever program has it. When a program of your computer has the port, commands can connect to that program. They can also take the port before it.
  - A process that outlives `destroy()` keeps the port, see [What it does not protect](#what-it-does-not-protect).
  - Commands cannot watch a folder for changes through macOS. For hot reload, let the dev server look at the files itself, in Vite with `server.watch.usePolling: true`.
- **Linux.** Every command has a network of its own, so the port on your computer is a free one on `127.0.0.1`. It opens with the first `connect()` and closes with `destroy()`.
  - The server may listen on `127.0.0.1`, `::1` or every address. Your network cannot reach it. Every program of your computer can.
  - For each new connection, the provider asks the running commands which of them has a server on the port, and takes the newest one. When none has, it closes the connection. It serves at most 512 connections to a port at once, and closes every further one. A client that closed its connection normally keeps its place until the server sends something or ends its side, or its command ends. A command that does not answer, for example because it is stopped, delays a connection by 5 seconds. The provider asks for 15 seconds at most, and then closes the connection. It can stop earlier when the client resets the connection. A client that closes its connection normally can still reach the server in this time.
  - The port `61080` is refused, because every command has its proxy there.

A command that calls its own server gets status 403 from the proxy, because the proxy forwards to no loopback address. `curl --noproxy '*'` calls the server directly.

## Your code: clone or direct mount

The sandbox can get your code in two ways, as in [Docker Sandboxes](https://docs.docker.com/ai/sandboxes/security/workspace/).

**Clone (the default, and the safe mode).** Without `dir`, each sandbox gets a new folder of its own, and TanStack clones your repository into it, for example with `workspace: { source: { type: "git", url } }`. The agent never writes your repository. Its work comes back only as commits, which never carry `.git/hooks`, `.git/config` or untracked files, and every change to a tracked file shows up in the diff. Review them, also the hooks and scripts that your repository tracks. Bring the commits in with `git fetch` or a pull request. Do not run git inside the sandbox's folder yourself: its hooks and config came from the agent and would run there. Prefer this mode for untrusted work.

**Direct mount (`dir`).** With `dir`, commands work in your real folder. The agent can change any file there, including `.git/hooks`, `.git/config` and ignored hook folders such as `.husky/_` or `.vite-hooks/_`, which `git diff` does not show. Your tools run these files later, outside the sandbox. Review them before you commit, push or build. The same holds for the `filesystem.allowWrite` entries. List the paths that must stay read-only in `filesystem.denyWrite`, for example:

```ts
seatbeltSandbox({
  dir: "~/code/my-project",
  filesystem: {
    denyWrite: [".envrc", ".vscode", ".husky", ".github/workflows"],
  },
});
```

The provider has no built-in list. No list of such files is complete: `package.json` scripts, a `Makefile` and the code itself also run outside the sandbox.

## Options

All options are optional. A path is absolute or starts with `~/`. A `/` at the end, `//` and `.` change nothing. After a symbolic link, `..` can mean two folders. `dir` and `baseDir` take it from the path as written, as `localProcessSandbox` does. `filesystem.allowWrite` takes it as the system does. `filesystem.denyWrite` and `secrets.deny.files` deny both. `create()` refuses `dir` and any entry of these three lists that leads through more than 32 links, except a relative `filesystem.denyWrite` entry on macOS: such a path leads nowhere there.

| Option | What it does |
| --- | --- |
| `dir` | The host folder behind the workspace, as in `localProcessSandbox`. Commands run and write in it. Without it, each sandbox gets a new folder in `baseDir`. |
| `baseDir` | The folder in which each sandbox gets its own folder, as in `localProcessSandbox`. Defaults to the system temp folder. It may be a symbolic link only in a folder that your process cannot write, such as `/tmp` on macOS, and must lead to the same folder for the provider's whole life. With `dir` and `removeOnDestroy: true`, it must lie outside `dir`, also outside the folder that a linked `dir` leads to: `destroy()` removes the folder or the link, and a path through `dir` then leads nowhere. Otherwise `create()` fails. |
| `removeOnDestroy` | Whether `destroy()` removes the workspace folder, as in `localProcessSandbox`. Defaults to `true` without `dir` and `false` with it. When `dir` is a symbolic link, `destroy()` removes the link and keeps the folder it leads to. When it cannot remove the link, it still removes the sandbox's own folders, and then rejects. |
| `fork` | Turns on `fork()` of a sandbox. Defaults to `false`: `fork()` then throws an `UnsupportedCapabilityError`. See [Forks and snapshots](#forks-and-snapshots). |
| `snapshots` | Turns on `snapshot()` of a sandbox, and `restoreSnapshot()` and `deleteSnapshot()` of the provider. Defaults to `false`. It works only without `dir`. With `true`, `defineSandbox()` makes a snapshot after every setup by itself, see [Forks and snapshots](#forks-and-snapshots). |
| `scrubEnv` | Environment variables that no command gets, as in `localProcessSandbox`. The same as `secrets.deny.env`. |
| `logger` | An object with a `warn(message, meta)` function that gets every warning of the provider, as in `localProcessSandbox`. `meta.error` holds the message of the error behind the warning, when there is one. An error that `warn` throws, or a promise of it that rejects, is ignored. Without `logger`, the warnings go to the console, while TanStack's own providers are silent. To silence this one, pass a `warn` that does nothing. |
| `network.allow` | The hosts that commands may reach: `api.github.com`, `*.example.com` (all subdomains, not `example.com` itself) or an IP address. Ports are not part of an entry. `"all"` allows every public host. By default, a sandbox allows only the model hosts of the adapter that creates it. See [Network access](#network-access). |
| `network.onBlocked` | A function that the provider calls for each request that the network rules refuse, with `sandboxId`, `host`, `port` and `reason`. The command gets its answer without waiting for it. When it throws or rejects, the provider logs a warning. While 100 calls of a sandbox have not settled, the provider skips further calls for it. |
| `network.reportBlocked` | Sends each request that the network rules refuse as a `sandbox.network.blocked` event into the chat stream. Defaults to `false`. It needs the bridge middleware, and works with and without `network.onBlocked`. See [Network access](#network-access). |
| `network.allowLocalBinding` | Lets a test suite start its own server and call it on loopback without the proxy (`NO_PROXY` names loopback). Defaults to `false`. On macOS it opens more than that: commands may listen on every TCP port and connect straight to any port of your Mac, see the warning below. On Linux every command has its own loopback, so the option opens only the tool bridges of the sandbox's run that were open when the command started. It has no effect when the policy denies network. |
| `publishPorts` | TCP ports of the sandbox that you can reach from your computer with `ports.connect()`, as in `dockerSandbox`. Defaults to none. On macOS, commands may listen on these ports, also on every interface. It has no effect when the policy denies network. See [Open a server of the sandbox](#open-a-server-of-the-sandbox). |
| `passEnv` | Host environment variables that commands get. Commands always get `PATH`, `LANG` and `LC_ALL`, and no other host variable unless you list it. |
| `secrets.deny.env` | Environment variables that are never in a command's environment, even when `passEnv`, the sandbox's `env` or a command's `env` sets them. A command can still read them from the environment of your process, see [What it does not protect](#what-it-does-not-protect). |
| `secrets.deny.files` | Files and folders that commands can neither read nor change. They add to the defaults: `~/.ssh`, `~/.aws`, `~/.azure`, `~/.config/gcloud`, `~/.config/gh`, `~/.docker`, `~/.git-credentials`, `~/.gnupg`, `~/.kube`, `~/.netrc` and, on macOS unless `keychain` is `true`, `~/Library/Keychains`. `create()` refuses an entry that holds `dir` or `baseDir`. |
| `filesystem.allowWrite` | More folders and files that commands may write. Commands cannot put a symbolic link in place of an entry, and cannot create, remove or rename a folder above it. The provider resolves each entry once, following links and `..` as the system does, and grants the folder it reaches. It drops an entry that the sandbox reaches through its workspace, home or temp folder or through another entry that it grants, also when a link there points outside: a command could point that link elsewhere for a later sandbox. For a fork, it also drops an entry that leads through `dir`. List the target of such a link instead. The relative `filesystem.denyWrite` entries still apply to the folder that it reaches inside those folders. Without such entries, the folders above it stay free, so on macOS `npm ci` can still remove `node_modules` when an entry lies inside it. With them, `npm ci` fails there and leaves `node_modules` nearly empty. On Linux, `create()` makes a missing entry as a folder, except where a deny rule or a read-only workspace lets no command make it, and a command can change a listed file but not replace it with another one. |
| `filesystem.denyWrite` | Files and folders that commands and `sandbox.fs` may not write in `dir` and in the `filesystem.allowWrite` entries, also when the policy denies file writes. They can neither create, change, remove, rename, link nor change extended attributes of them, nor remove or rename a folder above them or `dir` or the `filesystem.allowWrite` entry they lie in. An entry is a path. An absolute or `~/` path applies as given. Any other path applies only in `dir` and in each `filesystem.allowWrite` entry. Its last name may hold `*` for any part of that name, as in `.github/workflows/*.yml`, so every folder above a match is a path that the provider keeps in place. `*` never matches `/`. It is refused in a folder name, because a command could make a folder of a new name and move it into place, and so is `?`. When the path of an entry leads through a symbolic link, macOS also protects what it leads to when the sandbox opens, and Linux refuses the entry in `create()`. macOS ignores a link that leads to `dir`, to a `filesystem.allowWrite` entry or to a folder above one, because commands could then write nothing there. When a folder on the way cannot be read, `create()` fails. When a folder above a `*` entry is a link, commands on macOS can write nothing in the folder that it leads to. A file that a `*` entry matches, or that lies in a protected folder, can be a link itself: the link is protected, the file that it leads to is not. List that file too. On macOS paths ignore case, also on a case-sensitive volume. On Linux case counts, commands can create no new name at all in a folder of a `*` entry, and a `*` entry directly in `dir`, such as `.env*`, is refused: name the files instead. |
| `keychain` | Only on macOS. Lets commands use your login Keychain. Defaults to `false`. A sandbox whose `~/Library` is no folder, for example because a command put a file there, gets no link to your Keychain. See the warning below. |
| `trustd` | Only on macOS. Lets commands check certificates with `trustd`, the service of macOS. Defaults to `false`: commands then use the root certificates in `/etc/ssl/cert.pem`, which `SSL_CERT_FILE` names. Codex, `gh`, `git`, `uv` and `cargo` work with that, and so do programs in Go that target Go 1.27 or later. A program that ignores the file fails with `OSStatus -26276`. For a current `pip`, set `PIP_USE_DEPRECATED=legacy-certs` in the sandbox's `env` instead. See the warning below. |

> [!WARNING]
> On macOS with `network.allowLocalBinding: true`, a command's server may be reachable from your network. Seatbelt cannot limit a listener to loopback: its address filter knows only "this Mac", so a command can listen on every interface, also on `0.0.0.0` and on your Wi-Fi address, and other machines can connect unless a firewall stops them. Treat the option as an open port into the sandbox. A command can also connect to every port of your Mac, on loopback and on its other addresses: your local databases and dev servers, the tool bridges of other runs, and the proxy channel of every other sandbox in your process, which forwards to the hosts on that sandbox's allow-list. It can listen on a port before a program on your Mac that expects it, such as the login callback of a CLI. A process that outlives `destroy()` keeps all of this. Without it, a test server can still listen on a unix socket in the sandbox's home or temp folder, or in its workspace without `dir`.

> [!WARNING]
> With `keychain: true`, every command can ask macOS for any item in your login Keychain that a command line tool may read without a prompt. That includes the logins that `gh`, `git` or Claude Code keep there, not only the login of the agent you run. Use a token in the environment instead when you can.

> [!WARNING]
> With `trustd: true`, a command can send data to any host, also to one that is not in `network.allow`. `trustd` is the macOS service that checks certificates. It fetches the URLs that a certificate names, outside the sandbox and its proxy, and a command can make a certificate with any URL. So can a process that outlives `destroy()`. It stays closed when the policy denies network.

An invalid option, or one the provider does not know, throws a `TypeError` that names it. `dir`, `baseDir`, `removeOnDestroy`, `scrubEnv` and `passEnv` work as in `localProcessSandbox`. `sandbox.fs.watch` reports file events as there, so TanStack's `watchWorkspace` gets native events. It does not follow symbolic links. When your callback throws, or returns a promise that rejects, the provider logs a warning, and the watch goes on. The next event does not wait for that promise. If the watcher of a running watch ends by itself, for example because Linux has no inotify watch left or the workspace folder is gone, the provider logs a warning, and the next `sandbox.fs.watch` starts a new watcher. When commands change tens of thousands of files at once, Linux can drop events without a warning. A higher `fs.inotify.max_queued_events` helps. On Linux, a watch leaves out files and folders whose path below the watched folder is longer than 4,095 bytes, because no program can open such a path. On Linux with Node.js, on a file system that does not tell when a folder was made, such as NFS, 9p or ext4 with 128-byte inodes, Node.js reports a change of a folder's attributes as a rename. There, after a `touch` or `chmod` of the workspace folder itself, the watcher goes on while Linux still lists its watch of that folder, and ends, with the warning above, when it cannot read that list. A `touch` or `chmod` of a folder in the workspace makes the watcher read that folder again and report each of its entries once more. A folder below it that cannot be read at that moment, as after `chmod 311`, is followed again only at the `chmod` that gives the right back, and files made in it meanwhile are reported only then. On such a file system the same happens, also on Bun, when a folder in the workspace is removed and made again before the watcher looks, and a folder in the new one cannot be read. On Linux, while a folder above the workspace folder cannot be passed through, as after `chmod 644`, the watcher still reports the events it gets, but it cannot look into a new folder. No event comes when that folder can be passed through again, so the watcher looks into such a folder at the next event in the workspace or home folder after that. Until then, changes in the new folder are not reported. On Bun, `chmod 644` of a folder in the workspace can also report a path in that folder with the folder's own name: Bun reports the folder's own event under that name, and the watcher cannot look into the folder to tell it from an entry of that name. When a scan finds an entry with the workspace folder's name gone, the watcher reports its removal immediately and ignores the matching Bun notification if it arrives within a few milliseconds. A late notification can still repeat the event. If the workspace folder itself is renamed, Bun can report `rename <name>` for an entry of that name that never existed. Without birth times and without Linux's list of watches, as on gVisor, an entry of that name that is made and removed before the watcher looks ends the watcher: it cannot tell that from the workspace folder made again with the same inode. One case of the reverse is a known limit. On Bun without birth times, when the watcher has no line of its watch in that list, as on gVisor, or cannot read the list at that moment, a workspace folder that is removed, made again with the same inode, made unreadable with `chmod 311`, and given an entry of its own name, all before the watcher looks, does not end the watcher. It goes on with the watch of the removed folder and reports nothing more. Without birth times, when Linux drops events while the watcher cannot read a folder, it can follow each folder in that folder anew, and report their entries again, each time it looks at that folder after that, even before it can read the folder.

The `kill()` of `spawn()` takes a signal as `localProcessSandbox` does: a standard signal of this system by its name, such as `"SIGTERM"`, or any number that the system takes, 0 to 31 on macOS and 0 to 64 on Linux. 0 sends nothing and only checks that the command runs, and 34 to 64 are the real-time signals of Linux. Every other name or number rejects with a `TypeError` and sends nothing, such as a name of another system, `SIGPWR` on macOS or `SIGINFO` on Linux, a negative number or one with a fraction. `localProcessSandbox` sends `SIGTERM` for `NaN`, through a quirk of Node.js' `process.kill()`; here `NaN` rejects too. `kill()` sends the signal by its number, so it also sends `SIGEMT` (7) on macOS, which Node.js and Bun do not know by name. On macOS, a command that a signal without a name in Node.js or Bun ends, such as `SIGEMT`, gets the exit code 0, as in `localProcessSandbox`, because the runtime reports neither a code nor a signal for it. On Linux, bubblewrap gives every command that a signal ends 128 plus the number of the signal, as a shell does, also for a real-time signal: 168 for 40.

The provider keeps at most 100 MiB of the `stdout` of an `exec()` in the memory of your process, and at most 100 MiB of its `stderr`. When one of them is larger, the provider stops the command, and the call rejects with an error that names the limit. `sandbox.fs.read()` and `readBytes()` do the same for a file above 100 MiB. `localProcessSandbox` has no such limit. For more output, use `spawn()`, which streams it and has no limit, also to read a large file, for example with `cat`.

TanStack's `captureSandboxFiles()` reads every file of the workspace with `readBytes()`, so one file above 100 MiB makes it fail. With the `snapshots` option of `withSandbox()`, TanStack calls it at the end of each run. Leave such files out with `exclude` in the snapshot policy. Your function replaces TanStack's own, which leaves out `.git`, `node_modules` and `.env` files, so call that one too:

```ts
import { defaultSandboxSnapshotPolicy } from "@tanstack/ai-sandbox";

const { exclude } = defaultSandboxSnapshotPolicy();

const middleware = withSandbox(sandbox, {
  snapshots: {
    persistence,
    checkpoints,
    policy: {
      exclude: (path, kind) =>
        path === "recordings" || exclude?.(path, kind) === true,
    },
  },
});
```

When `destroy()` or its `signal` stops a `sandbox.fs.write()`, the file can stay empty or hold only the first part of the data, also in your own `dir`.

## What `create()` takes from TanStack

The provider takes the `SandboxCreateInput` that `withSandbox()` passes:

- `policy.capabilities.network: "deny"` (or a `policy.default` of `"deny"` without a network rule) gives the sandbox no network at all, the model hosts of the adapter included: no proxy channel, no proxy variables, and no network rule other than for unix sockets in the sandbox's own folders. `"allow"` and `"ask"` keep the allow-list; the harness adapter asks.
- `adapterName` opens the model hosts of that harness adapter: `claude-code`, `codex` or `grok-build`. Any other name opens nothing. The provider keeps the name in the sandbox's record, so a resumed sandbox has the same hosts.
- `policy.capabilities.fileWrite: "deny"` makes the workspace read-only for commands. The home and temp folders and the `filesystem.allowWrite` entries stay writable, and TanStack's own setup still writes through `sandbox.fs`, except the `filesystem.denyWrite` paths.
- `policy.commands` is enforced by the harness adapter, as with `localProcessSandbox`, not by the provider.
- `env`, `signal` and `workspace.root` are honored. TanStack itself sets up `workspace.source`, `setup` and `secrets` through the handle.
- `id` names one sandbox. `create()` with the `id` of a live sandbox destroys that sandbox first. TanStack does this when an instance record is older than `lifecycle.snapshotMaxAge`. The provider knows only the `id`s that it created itself. After a restart of your app, `create()` with the `id` leaves the earlier sandbox and its folder alone, also when you resumed it or restored it from a snapshot, because another process may still use it. Remove it with `destroy()` and its folder as the `id`. When `create()` cannot destroy the live sandbox, it rejects, and the next `create()` with the `id` tries again.
- The calls of one provider on one sandbox run one at a time, in the order you make them: `create()` with its `id`, `resume()`, `destroy()` and `handle.destroy()`. `fork()` and `snapshot()` do not wait for each other and keep no other call waiting, because a running command can make a copy last for ever. A `destroy()` of the sandbox, or a `create()` that replaces it, stops a copy that is not done: `fork()` or `snapshot()` then rejects and leaves nothing. Two providers with the same `baseDir` do not wait for each other, so do not call both on one sandbox at the same time. `handle.destroy()` acts only while the provider holds that handle: from `create()` or `resume()` until a `destroy()` removed the sandbox's folders, or a later `resume()` or `create()` took its place. Once a `destroy()` removed the folders, it resolves. After a later `resume()` or `create()` took its place, it returns the result of the handle's earlier `destroy()`, so it never closes a handle that a later `resume()` returned. A signal that aborts while a call waits stops it before it does anything. A `destroy()` that has started runs to its end, and then rejects with the abort.

**When its folder goes away.** `destroy()` removes the sandbox's folder. With `removeOnDestroy: false` and no `dir`, the workspace in it stays. TanStack keeps the sandbox after a run that completes or fails, so that the next run of the same thread can resume it. When a run is aborted, TanStack destroys its sandbox, unless the run is set up to go on without its client. If you never resume, set `lifecycle: { destroyOnComplete: true }` in `defineSandbox()`. TanStack keeps the ids of its sandboxes in memory unless you give it a store that lasts, for example in the `instances` option of `withSandbox()`. Without one, sandboxes that are still there when your app ends are never resumed, and their folders stay in `baseDir`. The default `baseDir` is the system temp folder, which the system empties by itself: macOS on a restart, and it may also remove files there that nobody used for three days. On Linux this depends on the distribution. For sandboxes that must last longer, set `baseDir` to another folder.

As in `localProcessSandbox`, a sandbox that you do not destroy keeps its folder and does not stop your process from exiting. If the proxy of the sandbox cannot let your process exit, for example on a runtime whose connections do not tell their server, it logs a warning, and the sandbox keeps your process alive. On macOS this lasts also after `destroy()`, as long as the provider keeps the port of the sandbox's channel bound, see Network under [What the sandbox protects](#what-the-sandbox-protects), until 64 more sandboxes of the provider are destroyed. Node.js and Bun let your process exit. An open `sandbox.fs.watch` and a running command do, also one from `spawn()`: stop the watch, and end the command. A connection to a server that does not end its side keeps your process alive for up to 10 minutes after its command ended. The handle's `id` is the sandbox's folder. `resume({ id })` and `destroy({ id })` also work in a new process, for example after a restart. They act only on a folder directly in `baseDir` whose name starts with `tanstack-sandbox-`, and a resumed sandbox keeps the network and file write policy of its `create()`. The provider keeps that policy in a record that no command of any provider can write, also when its `filesystem.allowWrite` holds the sandbox's folder. On macOS the record is the extended attribute `tanstack-seatbelt.record` of that folder. On Linux it is a file in `~/.local/state/tanstack-ai-sandbox-native`, or in `$XDG_STATE_HOME/tanstack-ai-sandbox-native`, which commands cannot see and `sandbox.fs` refuses, also when `dir` holds it. Forks leave it out. Two processes with a different `XDG_STATE_HOME` do not know each other's sandboxes: they cannot resume or destroy them, a command that may write the other's `baseDir` can write its sandboxes, and one that sees it can connect to the unix sockets of its commands. The record also says whether the workspace is a new folder or `dir`, which folders the workspace and the sandbox's folder are (device, inode and the time they were made), and `removeOnDestroy`. `resume()` and `destroy()` go by the record, not by the provider's options. When the provider's `dir` or `removeOnDestroy` differs from the record, or the user replaced the workspace folder, `resume()` resolves with `null` and `destroy()` removes only what lies in the sandbox's folder, never `dir`. When `destroy()` would remove `dir`, but your user may not look at it or at the folder that a linked `dir` leads to, it rejects and names the folder. This happens when a folder above it is closed, or when a command forbade it with an access control list on macOS. Give your user that right again, on macOS with `chmod -N`, and call `destroy()` again. When `dir` now leads to the same folder through other links, `resume()` works and `destroy()` keeps `dir`. When the sandbox's folder is not the one the record names, for example a copy, both leave it alone. When nothing is there, `destroy()` on Linux removes the record. `resume()` refuses a sandbox whose workspace, home or temp folder is no longer a folder, for example a symbolic link. On a Mac volume without extended attributes, such as exFAT, macOS keeps them in a `._` file that commands or `sandbox.fs` could write, so `resume()` refuses every sandbox there, and `destroy({ id })` in a new process keeps `dir`. On a file system that does not tell when a folder was made, a new folder can look like the old one, so `destroy()` never removes `dir` there. On macOS a folder with the same device and inode counts as another one only when it was made more than a second later than the recorded one, because a command can move that time back, and exFAT can show it a second later. This leaves three limits on macOS:

- A folder on another volume looks like `dir` when it has the same path, device number and inode and is not more than a second newer.
- FAT32 keeps the time in steps of two seconds, and exFAT can show it in steps of one second. A folder that you make again within about two seconds can look like the old one.
- When the time becomes later by more than a second, the old folder looks like a new one. A command can set it, and FAT32 keeps local time, so a change of your time zone can move it. Then `resume()` resolves with `null` and `destroy()` keeps `dir`.

Durable runs write their journals from inside the sandbox to `/tmp/tanstack-runs`, TanStack's default for `durability.journal`. Add that folder to `filesystem.allowWrite` when you use them. It is not writable by default because every sandbox on the machine shares it: a command could then append to another sandbox's journal, including a false end of run, and so change what that sandbox's client sees.

## Forks and snapshots

Both are off by default, and each has its own option:

```ts
const provider = seatbeltSandbox({ fork: true, snapshots: true });

const sandbox = await provider.create({});
const copy = await sandbox.fork?.();
const snapshot = await sandbox.snapshot?.("before the upgrade");

await sandbox.destroy();

if (snapshot) {
  const snapshotId = snapshot.id;
  const restored = await provider.restoreSnapshot?.({ snapshotId });

  await provider.deleteSnapshot?.({ snapshotId });
}
```

The types of TanStack make these methods optional, hence the `?.`.

**A fork** is a new sandbox with a copy of the workspace and the home folder. Afterwards each side changes on its own. A fork works with `dir` too: it copies `dir` into a folder of its own in `baseDir`, and never writes or removes `dir`, also when another provider resumes the fork. So a `filesystem.allowWrite` entry in `dir` gives a fork nothing, also when a link there leads outside, or when you moved `dir` and left a link at its old path. When you moved `dir` and left no link, the provider that resumes the fork does not know the new path, so do not list that path, or one in it, in its `filesystem.allowWrite`. `destroy()` always removes a fork, whatever `removeOnDestroy` says. `resume()` and `destroy()` take its `id` as that of any other sandbox. A fork cannot be made when `baseDir` lies in `dir`, and `resume()` gives `null` for a fork that lies in the provider's `dir`.

**A snapshot** is a copy of the same folders that no command can change. It has its own folder in `baseDir`, and its `id` is that folder. It stays when its sandbox goes, and after a restart of your app, until you call `deleteSnapshot()`. `restoreSnapshot()` makes a new sandbox from it, as often as you like. `resume()` gives `null` for the `id` of a snapshot, and `destroy()` leaves it alone. Snapshots work only without `dir`, and `create()` refuses a `baseDir` that a `filesystem.allowWrite` entry holds, because a running command could then change a snapshot.

> [!IMPORTANT]
> With `snapshots: true`, TanStack uses them by itself: `lifecycle.snapshot` of `defineSandbox()` then defaults to `"after-setup"`, so TanStack makes a snapshot after each setup and restores it when the sandbox is lost. Each one is a whole copy on your disk until TanStack replaces it, or until you call `destroy()` of the definition. Set `lifecycle.snapshot` to `"after-run"` for one after each run, or to `"none"`.

What a fork, a snapshot and a restored sandbox hold:

- Files, links, modes and times are kept. A link stays a link, so an absolute link into the old workspace still leads there. The same holds for files that name the old folder, such as a Python virtual environment.
- The home folder is copied whole. When an agent keeps its login there, each copy has the login too.
- The files of `secrets.deny.files` are left out and never read. The temp folder is left out too.
- A fork and a restored sandbox have the model hosts, the network and the file write policy of their source. The policy of `restoreSnapshot()` can take rights away, but not add any.
- `publishPorts` holds for a fork and a restored sandbox too. On macOS they share these ports with their source, so only one server at a time can use a port, see [Open a server of the sandbox](#open-a-server-of-the-sandbox).
- The variables of `create()` and `env.set()` are left out. Give them to the fork with `env.set()`, or to `restoreSnapshot()` as `env`. TanStack does this for the secrets of the workspace.

Limits:

- Commands go on while the sandbox is copied. A file that changes meanwhile can be copied half old and half new, and one that goes away can make the call reject. Stop the commands that write first.
- When a copy fails, its `signal` aborts, or `destroy()` of the sandbox stops it, the call rejects and leaves nothing. A file or folder that your user cannot read makes it fail. When your process is killed during a copy, the folder stays in `baseDir`, and you can remove it.
- A copy takes no space for unchanged files on APFS on macOS, and on Btrfs and XFS on Linux. Elsewhere, as on ext4, it takes as much space as the source. The time grows with the number of files: a project with `node_modules` and 50,000 files took 12 s on a Mac and 2 to 7 s on Linux.
- On Linux, an empty folder with the mode 1700 or 3700 is left out, because this mode marks a folder that [stands in for a missing path](#limits-on-linux).
- On macOS, unix sockets are left out, hard links become separate files, and the Locked flag and access control lists (ACLs) are not copied.
- `restoreSnapshot()` needs the same `network` options as the snapshot, unless one of the policies denies network. Otherwise it rejects. So after you change `network.allow`, `network.allowLocalBinding` or `trustd`, every run of a thread that has a snapshot fails, until you call `destroy({ threadId, runId })` of the definition.
- When a snapshot is gone or its folder was changed, `restoreSnapshot()` rejects, and so does every run of `defineSandbox()` that needs it. Call `destroy({ threadId, runId })` of the definition to start again.
- Without `snapshots: true`, the provider has no `deleteSnapshot()`. Delete your snapshots before you turn the option off.
- On Linux, a running command whose `filesystem.allowWrite` holds this `baseDir` can write a fork that is made after the command started, also when it is a command of the sandbox that you fork. A command of another provider can write a new snapshot in the same way. The next command cannot. Keep `baseDir` outside such entries.

## What the sandbox protects

- **Writes.** Commands can write only to the workspace, the sandbox's own home and temp folders (`HOME`, `TMPDIR`, also `CLAUDE_CODE_TMPDIR` and `XDG_RUNTIME_DIR`, where pnpm keeps its store locks) and `filesystem.allowWrite`. Inside `dir` and inside a `filesystem.allowWrite` entry, a command cannot write the sandbox folder of another sandbox, nor its own outside its workspace, home and temp folder. macOS knows such a folder by its name (`tanstack-sandbox-` and six letters or digits, also with `._` before it), at any depth, so commands there cannot write a folder of your own with such a name either, such as `packages/tanstack-sandbox-docker`. Linux knows it by the sandbox's record and hides it, when the sandbox exists before the command starts. Linux also has a limit with named pipes, see [What it does not protect](#what-it-does-not-protect). So a command cannot write another sandbox of the provider when `baseDir` lies there, and cannot write its own workspace when the policy denies file writes. For the sandboxes of other providers there, see the limits below. On macOS, an entry that is itself named like a sandbox folder, or lies inside one, stays writable when neither `dir` nor another entry holds it.
- **Your home folder.** `HOME` is a folder of the sandbox that `destroy()` removes, as in a container. A host login that TanStack lends to a run, such as Codex's `~/.codex/auth.json`, is copied into it and removed after the run. A refreshed token is copied back to your file.
- **Your Keychain (macOS).** Unless you set `keychain: true`, commands cannot read your login Keychain: `~/Library/Keychains` is on the deny list, the sandbox's home has no link to it, and the profile denies the `com.apple.securityd.xpc` service. `security` still runs, but its list of keychains holds only `/Library/Keychains/System.keychain`. So `security find-generic-password` searches only that file and finds no item of your login Keychain. Commands can still reach `com.apple.SecurityServer`, which holds the system's settings for root certificates.
- **Secret files.** Commands cannot read, change or rename the denied files and folders. On Linux this also holds where the same folder, or something from inside it, is mounted at a second place, unless that place holds a folder that the sandbox needs, such as its workspace or a folder of `PATH`. The same goes for `filesystem.denyWrite` and for the unix sockets of your programs.
- **Network.** Commands can connect only to a proxy in your process, and to unix sockets in the sandbox's home and temp folders and in its workspace without `dir`, so a command can serve and call its own server on such a socket. They cannot connect to a unix socket where it lies in `dir` or a `filesystem.allowWrite` entry, with limits that [What it does not protect](#what-it-does-not-protect) names. On macOS, `network.allowLocalBinding` also opens every port of your Mac and lets commands listen on every interface, see the warning above, and `publishPorts` does the same for the ports it lists. The proxy forwards a request only to a host that `network.allow` or the sandbox's adapter allows. It refuses every address of your own computer, public ones included, and every private, link-local and cloud metadata address, unless the list names the address itself. This also holds when a name resolves to one, and always with `"all"`. Every sandbox has its own channel into the proxy, so a command cannot borrow another sandbox's allow-list or see which hosts another sandbox was refused, unless on macOS `network.allowLocalBinding` lets it connect to that channel directly. On Linux, every command has its own network with nothing but its own loopback, which leaves out [vsock](#what-it-does-not-protect). A small relay in it, which runs with the Node.js or Bun of your process, hands requests to the proxy over a unix socket. On macOS, commands connect to a port of the proxy, on its IPv4 address only, so a listener on the IPv6 loopback address with the same port is out of their reach. After `destroy()`, the provider there keeps the port of the sandbox's channel bound and closes every connection to it at once, for the last 64 sandboxes of the provider that were destroyed. Meanwhile no later channel and no other listener in your process can take the port, so a process that outlives `destroy()` reaches nothing on it. With `network.allowLocalBinding`, that process can still connect straight to every port of your Mac. This costs one file descriptor per kept port, 64 at most per provider, and does not keep your process alive, unless the proxy could not let it exit, see above. The proxy never connects to a port of its own channels, of another sandbox's tool bridge, or of `publishPorts`, even when the allow-list names a loopback address or another address of your computer. This holds across all providers in your process. On macOS it holds for a port of `publishPorts` until your process exits, and no later channel and no later tool bridge of the middleware takes such a port, because a process that outlives `destroy()` can still use it. When the system gives a new bridge 10 such ports in a row, the run fails. `create()` refuses a port that a channel or a bridge has at that moment. On Linux, the host reaches a published port through the relay of the command: the relay connects to your process over a second unix socket, which only a sandbox with `publishPorts` has. A command can use this socket too, but it gets only connections to the published ports of its own sandbox, as a server on such a port does. Commands get `HTTP_PROXY`, `HTTPS_PROXY`, the lowercase forms and `NODE_USE_ENV_PROXY=1`, so `curl`, `git` and Node's `fetch` use it. On macOS they also get `SSL_CERT_FILE=/etc/ssl/cert.pem`, the root certificates of macOS. To use others, such as those of your company, set `SSL_CERT_FILE` in the sandbox's `env`.
- **Host tool bridges.** With the bridge middleware, the tool bridge that a run starts on `127.0.0.1` opens for the sandbox of that run: the proxy forwards its commands' requests to the bridge's port until the bridge closes. Without `network.allowLocalBinding`, commands cannot connect to the port directly, so a command that outlives the bridge has no way to it, and every other loopback port stays closed, and so does the bridge for other sandboxes. With it, every command on macOS can connect to every bridge, and a command on Linux to the bridges of its own run. Only the bridge that the middleware starts for a run counts, so a command cannot open a port. A bridge that TanStack's default provisioner starts stays closed, unless the allow-list names a loopback address such as `127.0.0.1`: then the proxy forwards to every loopback port that is not a channel or a bridge of this middleware, that bridge included. Such a bridge still asks for its bearer token, which TanStack gives only to the run that started it.
- **Environment.** Commands get only the variables above, never a denied one. They get no proxy variable (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY` in any case, or `NODE_USE_ENV_PROXY`) from `passEnv` or `env`: the sandbox sets its own, or none without network.
- **Leftover processes.** Each command leads its own process group. When the command exits, the rest of its group is stopped. `exec()` and the `wait()` of `spawn()` return after that. `destroy()` stops every group, then closes the sandbox's proxy channel. Calling `destroy()` again returns the same result. On macOS, a process that leaves its group is the exception, see below. On Linux, every process that a command started ends with it, also when your process is killed. When your process gets SIGKILL in the moment in which a command starts, the command does not run, but an idle `bwrap` process can stay ([a bug in bubblewrap](https://github.com/containers/bubblewrap/issues/845)).
- **Other processes (Linux).** A command sees only its own processes, so it cannot read the environment of your process or stop another program.
- **Host file access.** `sandbox.fs` refuses paths outside the workspace and the sandbox's home. Each call runs as a small command in its own small sandbox, which may write only the sandbox's workspace, home and temp folders, never a `filesystem.denyWrite` path, and read only them and the system files. On Linux, a call that only reads can write nothing at all. So the kernel checks the path that the call really opens, also when a command swaps a folder for a symbolic link during the call. The provider sets up and removes the sandbox's folders the same way, in a sandbox that may write only them, so `create()`, `resume()` and `destroy()` never follow a link that a command planted. Commands cannot remove or rename the workspace, home and temp folders, the sandbox's own folder, or any folder above them or above a `filesystem.allowWrite` entry. They also cannot create such a folder when it is missing. So a command that may write a folder above one of these paths cannot move it away and put a folder of links in its place. `sandbox.fs` reads and writes only regular files: for a named pipe, a socket or a device, `read()`, `readBytes()` and `write()` reject. On macOS this also holds when a command swaps the file for a named pipe during the call. On Linux, a command can still swap the file for a named pipe at the moment in which the call opens it. Such a call stays open until something opens the other end of the pipe, its `signal` aborts, or the sandbox is destroyed. `destroy()` stops every open `sandbox.fs` call, and the call rejects. `fs.watch` watches the whole workspace or home folder and reports only the events under the path, so a link in the path cannot point the watch at another folder.

On an Apple Silicon Mac, a command takes about 15 ms (median of 25 runs of `true`), and a `sandbox.fs` call 10 to 17 ms (median of 25 calls of each method). Most of it is `sandbox-exec` itself. On Linux, a command takes about 30 ms under Node.js and 18 ms under Bun, and about 10 ms without network, because then it needs no relay (medians of 25 runs of `true` in a Debian 13 container on the same Mac). On both, `create()`, `resume()` and `destroy()` each run one more such command for the folders.

## What it does not protect

- **Reads.** Commands can read every file except the denied ones, including other projects and, on macOS, other sandboxes' workspaces. On Linux, a command does not see the folder of another sandbox that exists when the command starts, unless your `dir`, a `filesystem.allowWrite` entry, a folder of your `PATH`, or the Node.js or Bun that runs your process lies in it. When a `filesystem.allowWrite` entry holds that whole sandbox, the command sees your `dir` in it, but no other entry in it. It can still read snapshots, and the workspace that a destroyed sandbox left. List every secret file in `secrets.deny.files`. On Linux, commands do not see your `/tmp` and `/run`, except what lies in the sandbox's own folders, `dir`, `filesystem.allowWrite`, a folder there that your `PATH` names without `..`, or the folder of the Node.js or Bun that runs your process. When that program lies directly in `/tmp` or `/run`, and your `PATH` does not name that folder, commands see only the program.
- **The environment of your processes (macOS).** A command can read the arguments and the environment of every process of your user, including the process that runs the provider, through `sysctl` with `KERN_PROCARGS2`. No Seatbelt rule stops this without stopping every command. `secrets.deny.env` keeps a variable out of a command's environment, not out of its reach. Start your process without the secrets that commands must not see in its environment, for example by reading them from a file in `secrets.deny.files`.
- **Allowed hosts.** The proxy compares the host name that a command asks for. It does not open HTTPS, so it does not see what goes through a tunnel. On a content network that serves many sites from one address, a command can reach another site through the tunnel of an allowed one. A command can send anything it can read to an allowed host. That includes the model hosts that the adapter opens by itself: a command can use them with a key of its own, not only with yours. With `network.allow: "all"`, it can send it to every server on the internet. Allow only the hosts the agent needs.
- **Public addresses near you, with `network.allow: "all"`.** The proxy knows the addresses of your own computer, and knows another local machine by its private address. It treats a public address of another machine in your network as a public host, as IPv6 addresses often are. A service that listens there and that no firewall closes is open to commands. The same holds for the public address of a router that forwards a port to your computer.
- **Unix sockets of your programs in `dir` or a `filesystem.allowWrite` entry.** A command can reach a program of yours that listens on a unix socket there, such as Docker or a process manager like Overmind that runs commands outside the sandbox on request. On macOS, Seatbelt checks the socket's path only when a command connects, so the command moves the socket, or its folder, to its temp folder and connects there. On Linux, every open socket that a command could connect to when it starts is hidden, anywhere on the host. A command still reaches a socket that your program opens while the command runs, and one that the program opened by a relative path or whose folder was moved since, because the system then does not tell where it is. It also reaches a socket whose path is not valid UTF-8. It reaches a socket of a program in another network namespace, for example a Docker container that puts its socket into `dir` through a bind mount. It reaches a socket that its program opened through a symbolic link when your user may not enter the folder of that link, or when an earlier command removed or moved the link or closed its folder with `chmod`, because the system names only the path that the program opened. When two sandboxes use the same `dir`, a command of one reaches a socket that a command of the other opens there. Keep such sockets outside `dir` and the `filesystem.allowWrite` entries.
- **Named pipes of your programs (Linux).** A command can write into and read from a named pipe (FIFO) that the file modes let your user open, anywhere on the host except in `/tmp` and `/run`, also when `filesystem.denyWrite` names it: Linux does not apply a read-only mount to pipes, and has no list of them. A program of yours that runs what it reads from such a pipe then runs it outside the sandbox. Put the pipe, or its folder, on `secrets.deny.files`.
- **vsock (Linux).** Virtual machines talk to their host over vsock sockets, which a network of its own does not close. A command can connect to them, also when the policy denies network. This matters when your computer is a virtual machine whose host has a vsock service, when it runs virtual machines with one, or when a program on it listens on vsock. Linux versions that have the file `/proc/sys/net/vsock/child_ns_mode` can close it for new networks: run `sudo sysctl net.vsock.child_ns_mode=local` before you start the app. The setting stays until the next restart and holds for containers too.
- **Your folder with `dir`.** A command can change every file there that `filesystem.denyWrite` does not name, including `.git/hooks`, `.git/config` and other files that your own tools run later. See [Your code: clone or direct mount](#your-code-clone-or-direct-mount).
- **A folder on the way to a `filesystem.denyWrite` entry that does not exist yet (macOS).** A command cannot rename an existing folder above an entry, but where the folder is missing, it can move a prepared folder into its place, for example `.github` with a `workflows` folder inside for the entry `.github/workflows`. It can also put a link there. Later sandboxes then protect the folder that the link leads to and keep the link in place, until you remove it. Name the folder itself, here `.github`, when that matters.
- **A `filesystem.allowWrite` entry inside `dir` or inside another entry that is replaced.** The relative `filesystem.denyWrite` entries apply to the folder that the entry reaches at `create()`. When a link is on the entry's path, a command can put a folder with a denied file in place of the link. On macOS it can also move such a folder to an entry that does not exist yet. On Linux it can make the entry again with a denied file when your own tools remove the entry while the sandbox lives.
- **Other sandboxes with `baseDir` inside `dir` or a `filesystem.allowWrite` entry.** `sandbox.fs` can write the home folder of another sandbox in `dir`. On macOS, a command can also move a folder above the `baseDir` of another provider, or that `baseDir` itself, to its temp folder, write to the sandboxes in it and move it back. Keep `baseDir` outside, as by default, when several sandboxes run at once.
- **Processes that leave their group (macOS).** A process that calls `setsid()`, for example through Perl or Node's `spawn()` with `detached: true`, escapes the group stop and survives `destroy()`. macOS offers no way to find the processes of one Seatbelt sandbox without native code, so the provider cannot stop it. While it holds the output of its command open, `exec()` resolves only when it ends, also after `destroy()`. Such a process keeps the rights of its profile. It can read every file that is not denied, write the workspace when that stays (`dir`, or `removeOnDestroy: false`), write the `filesystem.allowWrite` folders, and use the Keychain with `keychain: true`. Without `network.allowLocalBinding` and `trustd`, it has no network: `destroy()` closes its proxy channel, and its profile allows no other connection. With `trustd: true`, it can still have `trustd` send data to any host. With `network.allowLocalBinding`, the process keeps its listeners and its direct connections to every port of your Mac, and with `publishPorts` those on the published ports. The port of that channel stays bound in your process until 64 more sandboxes of the same provider are destroyed, so no other listener can take it meanwhile. After that, or after your process exits, a later channel or another program may listen on the same loopback port, and the process can connect to it.
- **Locked files (macOS).** `destroy()` removes a file that a command locked in the sandbox's own folders, with an access control list (ACL) or with the flags `uchg` and `uappnd`. With `removeOnDestroy: true`, it also removes a file in `dir` that an ACL keeps from being deleted. It keeps a file in `dir` with the flag `uchg`, which Finder shows as Locked, because you may have locked it yourself. It also keeps a locked file that has a second hard link, because unlocking it would unlock the other name too. When such a file is in a folder that `destroy()` has to remove, it rejects and names the file. Run `chflags -R nouchg,nouappnd` on the folder, remove an ACL with `chmod -N <file>`, and call `destroy()` again. Do not use `chmod -RN`: it follows links, so it can change files outside the folder.
- **Links that are already there.** On macOS, commands cannot change a symbolic link that the path of `dir`, of `baseDir` or of a `filesystem.allowWrite`, `filesystem.denyWrite` or `secrets.deny.files` entry leads through, unless the provider drops the `allowWrite` entry, so every later sandbox gets the same folders and files. On Linux, `create()` refuses a path that leads through a symbolic link in a folder that commands may write, and names the link. The same holds for the folder of the provider's records, so set `XDG_STATE_HOME` to the real path when it is behind such a link.
- **Other providers' paths.** A provider keeps in place only the paths of its own sandboxes. When `filesystem.allowWrite` of one provider holds the `dir` or a `filesystem.allowWrite` entry of another provider, a command of the first can move a folder above that path, or point a link on its way elsewhere. The same holds for an entry in the `dir` of another provider. Give each provider a `dir` and `filesystem.allowWrite` outside the others' `dir` and `filesystem.allowWrite`.
- **Case in paths (macOS).** Seatbelt compares the paths in a profile without regard to case, also on a case-sensitive volume. There, a `filesystem.allowWrite` entry also grants a folder whose path differs from it only in case, and the provider drops an entry that differs from the workspace only in case, so the policy's file write deny still holds.
- **Other names of the same file (macOS).** A path through `/System/Volumes/Data` counts as the normal path. A path through `/.vol` or `/.nofollow` does not: such an entry of `secrets.deny.files` or `filesystem.denyWrite` protects nothing. And the provider does not see that such an entry of `filesystem.allowWrite` lies in `dir` or in another entry, so a command can put a link there that opens another folder to later sandboxes. Write the normal path.
- **Files that your system runs later.** A command that may write `~/Library` on macOS or `~/.config` on Linux can add a program there that starts at your next login, outside the sandbox, for example in `~/Library/LaunchAgents` or `~/.config/autostart`. Allow only the folders that the agent needs, or name these in `filesystem.denyWrite`.
- **launchd's list of services (macOS).** Commands can read the services that launchd runs, for example with `launchctl print system`. A Seatbelt profile cannot deny this: `launchctl` talks to launchd over the bootstrap port, not over a Mach lookup that a profile controls. It refuses to start, stop or change a service for a command, and `open`, `at` and `crontab` fail too.
- **Other tools than HTTP.** There is no SOCKS proxy, so `git` over SSH does not work. Use HTTPS.
- **The temp folder (macOS).** Programs that ignore `TMPDIR` and write to the per-user temp folder, such as `mktemp` without a template, fail.
- **Secrets that you pass.** A command can read a secret that it gets through `passEnv` or `env`, such as the login of the agent, and send it to an allowed host. Pass only what the agent needs, and give a token only the rights it needs.

## Limits on Linux

- **`net.ipv4.ip_nonlocal_bind` and `net.ipv6.ip_nonlocal_bind` must be `0`,** as they are by default. Some load balancers set them to `1`. The proxy then takes every address for one of your computer and refuses it, unless `network.allow` names the address.
- **The proxy does not know an IPv6 address that only a `local` route gives to your computer,** as in `ip -6 route add local 2001:db8::/64 dev lo`. It treats such an address as a public host. Do not use `network.allow: "all"` there when a service listens on every address.
- **The rules of a command cover what exists when it starts.** Seatbelt checks every access, bubblewrap sets up the folders once per command. When you, or another provider, add a secret file, a `filesystem.denyWrite` file, a unix socket or a sandbox in a folder that a running command sees, that command can use it. The next command cannot. The same holds for a mount that your system adds while a command runs, such as a USB stick: where the system shares its mounts, as most do with systemd, the command sees it and can write to it. Keep this in mind for long commands that you start with `spawn()`.
- **Empty folders stand in for missing paths.** While a command runs, each denied path that does not exist yet is an empty folder in `dir` or the `filesystem.allowWrite` entry, also for you, so that no command can create it. You and `sandbox.fs` see in it a folder `tanstack-sandbox-hold-…` for each command that needs it. The folder goes when the last command that needs it ends, also when commands of several processes run at the same time. An empty folder of your own stays, unless it has the mode 1700 that marks a stand-in. If your process is killed with SIGKILL, the stand-in stays, and you can remove it. When you put a file into a stand-in, the folder stays too, and only you can open it. On a file system without modes, such as FAT, commands that run at the same time can also leave one behind. The calls of `sandbox.fs` that write make these folders too, and `sandbox.fs.mkdir()` of such a path fails. The calls that only read, and `fs.watch`, make none.
- **A record that cannot be read stops `create()`.** The provider hides other sandboxes by their records. When it cannot read one, or finds no folder name in it, `create()` and every command reject with the name of the file. Remove the file when its sandbox is gone. The same happens when the system reports an error for the folder of another sandbox, or gives no answer for 10 seconds, as for one on a network drive that hangs. `create()` also refuses when `/proc/self/mountinfo`, the list of mounts, cannot be read.
- **A network drive that hangs can block `create()` when it holds a path of yours.** There is no time limit for `dir`, `baseDir`, the `filesystem.allowWrite`, `filesystem.denyWrite` and `secrets.deny.files` entries, the folders of `PATH` and the unix sockets of your programs. Node.js also cannot stop a file system call that hangs. Each one keeps one of the 4 threads that Node.js has for files, also after `create()` rejected, and with 4 of them every file call of your process waits. Set `UV_THREADPOOL_SIZE` higher, or remove the drive, when that happens.
- **The kernel's keys.** A command can read the keys in the session keyring that your process has, for example with `keyctl`. Few programs keep secrets there. Start your process with `keyctl session - <command>` to give it an empty one.
- **Each command has its own `/tmp` and its own loopback.** A server that one command starts cannot be reached from another command or from your network, and from you only on a port of `publishPorts`. Leave files for a later command in `$TMPDIR`.
- **Some folders are mounts of their own.** These are the folders above a denied path and above a unix socket of your programs. `mv` to or from such a folder copies the files, and a hard link into it fails.
- **A folder that your user may not list is hidden whole when a command could reach something in it that must be hidden:** a unix socket, a second mount of a denied path, or another sandbox. bubblewrap cannot hide a single file there. For a second mount of a `filesystem.denyWrite` path, the whole folder is read-only instead. A command can close a folder that it may write, with `chmod 000`: then this holds for the next command too. When your user may not enter a folder above a denied path, the provider cannot see whether that path leads elsewhere. So `create()`, and every command and file call after a command ran `chmod 000 .github`, reject and name the folder until you run `chmod u+rwx .github`. The same happens in `dir` or a `filesystem.allowWrite` entry when your user may not list or not write that folder and the denied path does not exist yet, and when your user may not list the folder of a `*` entry. A denied path that exists in a read-only folder works. When the hidden folder is one that the sandbox mounts itself, such as `dir`, a `filesystem.allowWrite` entry, or the folder that holds the sandbox's home or temp folder, or when it holds a folder of `PATH` or the folder of the Node.js or Bun program that runs your process, `create()` refuses and names both. `create()` also refuses when `/proc/net/unix`, the list of open sockets, cannot be read.
- **When your process runs as root,** commands have no root powers. They cannot read or write files of other users that their modes protect. A command with network also starts the Node.js or Bun of your process, so that program must lie where every user can reach it, not in the private home folder of another user.
- **Many files in the folder of a `*` entry.** A `filesystem.denyWrite` entry such as `data/*.json` needs one mount per file in that folder, and bubblewrap gets slow with many. A command takes about 0.1 s to start with 100 files there, 0.5 s with 500 and 2 s with 1,000. With more than about 2,500 it fails.

## Platforms

- **macOS and Linux.** `seatbeltSandbox()` throws a `NativeSandboxUnavailableError` on any system other than macOS, and `bubblewrapSandbox()` on any other than Linux. The error names the provider of the other system. `create()` rejects with the same error when the host cannot run the sandbox, see [Install](#install). The tests run on macOS, Debian 13 (bubblewrap 0.12), Ubuntu 24.04 (bubblewrap 0.9) and Ubuntu 26.04 (bubblewrap 0.11).
- **Node.js and Bun.** The provider and its proxy run in your process on both. On Linux, the sandbox starts the runtime of your process again for each command with network, so `create()` refuses a Node.js single executable. Run the app with `node` or `bun`, or compile it with `bun build --compile`. Electron is not tested.

## Credits

The system rules of the Seatbelt profile (processes, Mach services, IPC, sysctl, devices), the rule that keeps denied folders from being renamed, and the wildcard rule of the allow-list follow [`@anthropic-ai/sandbox-runtime`](https://github.com/anthropics/sandbox-runtime) (Apache-2.0).
