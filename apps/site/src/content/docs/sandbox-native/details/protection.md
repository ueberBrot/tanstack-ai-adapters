---
title: Protection in detail
description: Everything that the sandbox protects, and everything that it does not.
sidebar:
  label: Protection
---

[What it protects](/tanstack-ai-adapters/sandbox-native/protection/) and [Limits](/tanstack-ai-adapters/sandbox-native/limits/) are the short versions of this page.

## What the sandbox protects

### Writes

Commands can write only to the workspace, the sandbox's own home and temp folders (`HOME`, `TMPDIR`, also `CLAUDE_CODE_TMPDIR` and `XDG_RUNTIME_DIR`, where pnpm keeps its store locks) and `filesystem.allowWrite`.

Inside `dir` and inside a `filesystem.allowWrite` entry, a command cannot write the sandbox folder of another sandbox, nor its own outside its workspace, home and temp folder.

macOS knows such a folder by its name (`tanstack-sandbox-` and six letters or digits, also with `._` before it), at any depth, so commands there cannot write a folder of your own with such a name either, such as `packages/tanstack-sandbox-docker`.

Linux knows it by the sandbox's record and hides it, when the sandbox exists before the command starts. Linux also has a limit with named pipes, see [What it does not protect](/tanstack-ai-adapters/sandbox-native/details/protection/#what-it-does-not-protect).

So a command cannot write another sandbox of the provider when `baseDir` lies in `dir` or in a `filesystem.allowWrite` entry, and cannot write its own workspace when the policy denies file writes. For the sandboxes of other providers there, see the limits below.

On macOS, an entry that is itself named like a sandbox folder, or lies inside one, stays writable when neither `dir` nor another entry holds it.

### Your home folder

`HOME` is a folder of the sandbox that `destroy()` removes, as in a container.

A host login that TanStack lends to a run, such as Codex's `~/.codex/auth.json`, is copied into it and removed after the run. A refreshed token is copied back to your file.

### Your Keychain (macOS)

Unless you set `keychain: true`, commands cannot read your login Keychain: `~/Library/Keychains` is on the deny list, the sandbox's home has no link to it, and the profile denies the `com.apple.securityd.xpc` service.

`security` still runs, but its list of keychains holds only `/Library/Keychains/System.keychain`. So `security find-generic-password` searches only that file and finds no item of your login Keychain. Commands can still reach `com.apple.SecurityServer`, which holds the system's settings for root certificates.

### Secret files

Commands cannot read, change or rename the denied files and folders. On Linux this also holds where the same folder, or something from inside it, is mounted at a second place, unless that place holds a folder that the sandbox needs, such as its workspace or a folder of `PATH`. The same goes for `filesystem.denyWrite` and for the unix sockets of your programs.

### Network

Commands can connect only to a proxy in your process, and to unix sockets in the sandbox's home and temp folders and in its workspace without `dir`, so a command can serve and call its own server on such a socket.

They cannot connect to a unix socket where it lies in `dir` or a `filesystem.allowWrite` entry, with limits that [What it does not protect](/tanstack-ai-adapters/sandbox-native/details/protection/#what-it-does-not-protect) names.

On macOS, `network.allowLocalBinding` also opens every port of your Mac and lets commands listen on every interface, see [the option](/tanstack-ai-adapters/sandbox-native/details/options/#networkallowlocalbinding), and `publishPorts` does the same for the ports it lists.

#### Which hosts the proxy allows

The proxy forwards a request only to a host that `network.allow` or the sandbox's adapter allows. It refuses every address of your own computer, public ones included, and every private, link-local and cloud metadata address, unless the list names the address itself. This also holds when a name resolves to one, and always with `"all"`.

#### The channel of a sandbox

Every sandbox has its own channel into the proxy, so a command cannot borrow another sandbox's allow-list or see which hosts another sandbox was refused, unless on macOS `network.allowLocalBinding` lets it connect to that channel directly.

On Linux, every command has its own network with nothing but its own loopback, which leaves out [vsock](/tanstack-ai-adapters/sandbox-native/details/protection/#what-it-does-not-protect). A small relay in it, which runs with the Node.js or Bun of your process, hands requests to the proxy over a unix socket.

On macOS, commands connect to a port of the proxy, on its IPv4 address only, so a listener on the IPv6 loopback address with the same port is out of their reach.

On macOS, after `destroy()`, the provider keeps the port of the sandbox's channel bound and closes every connection to it at once, for the last 64 sandboxes of the provider that were destroyed. Meanwhile no later channel and no other listener in your process can take the port, so a process that outlives `destroy()` reaches nothing on it.

With `network.allowLocalBinding`, that process can still connect straight to every port of your Mac.

Keeping these ports costs one file descriptor each, 64 at most per provider, and does not keep your process alive, unless the proxy could not let it exit, see [Lifecycle](/tanstack-ai-adapters/sandbox-native/details/lifecycle/#when-your-process-can-exit).

#### Ports that the proxy never opens

The proxy never connects to a port of its own channels, of another sandbox's tool bridge, or of `publishPorts`, even when the allow-list names a loopback address or another address of your computer. This holds across all providers in your process.

On macOS it holds for a port of `publishPorts` until your process exits, and no later channel and no later tool bridge of the middleware takes such a port, because a process that outlives `destroy()` can still use it. When the system gives a new bridge 10 such ports in a row, the run fails. `create()` refuses a port that a channel or a bridge has at that moment.

On Linux, the host reaches a published port through the relay of the command: the relay connects to your process over a second unix socket, which only a sandbox with `publishPorts` has. A command can use this socket too, but it gets only connections to the published ports of its own sandbox, as a server on such a port does.

#### Proxy variables

Commands get `HTTP_PROXY`, `HTTPS_PROXY`, the lowercase forms and `NODE_USE_ENV_PROXY=1`, so `curl`, `git` and Node's `fetch` use it.

On macOS they also get `SSL_CERT_FILE=/etc/ssl/cert.pem`, the root certificates of macOS. To use others, such as those of your company, set `SSL_CERT_FILE` in the sandbox's `env`.

### Host tool bridges

With the bridge middleware, the tool bridge that a run starts on `127.0.0.1` opens for the sandbox of that run: the proxy forwards its commands' requests to the bridge's port until the bridge closes.

Without `network.allowLocalBinding`, commands cannot connect to the port directly, so a command that outlives the bridge has no way to it, and every other loopback port stays closed, and so does the bridge for other sandboxes. With it, every command on macOS can connect to every bridge, and a command on Linux to the bridges of its own run.

Only the bridge that the middleware starts for a run counts, so a command cannot open a port. A bridge that TanStack's default provisioner starts stays closed, unless the allow-list names a loopback address such as `127.0.0.1`: then the proxy forwards to every loopback port that is not a channel or a bridge of this middleware, that bridge included. Such a bridge still asks for its bearer token, which TanStack gives only to the run that started it.

### Environment

Commands get only the variables of [`passEnv`](/tanstack-ai-adapters/sandbox-native/details/options/#passenv), of `env` and of the sandbox itself, never a denied one. They get no proxy variable (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY` in any case, or `NODE_USE_ENV_PROXY`) from `passEnv` or `env`: the sandbox sets its own, or none without network.

### Leftover processes

Each command leads its own process group. When the command exits, the rest of its group is stopped. `exec()` and the `wait()` of `spawn()` return after that.

`destroy()` stops every group, then closes the sandbox's proxy channel. Calling `destroy()` again returns the same result.

On macOS, a process that leaves its group is the exception, see [Processes that leave their group](/tanstack-ai-adapters/sandbox-native/details/protection/#processes-that-leave-their-group-macos).

On Linux, every process that a command started ends with it, also when your process is killed. When your process gets SIGKILL in the moment in which a command starts, the command does not run, but an idle `bwrap` process can stay ([a bug in bubblewrap](https://github.com/containers/bubblewrap/issues/845)).

### Other processes (Linux)

A command sees only its own processes, so it cannot read the environment of your process or stop another program.

### Host file access

`sandbox.fs` refuses paths outside the workspace and the sandbox's home.

Each call runs as a small command in its own small sandbox, which may write only the sandbox's workspace, home and temp folders, never a `filesystem.denyWrite` path, and read only them and the system files. On Linux, a call that only reads can write nothing at all. So the kernel checks the path that the call really opens, also when a command swaps a folder for a symbolic link during the call.

The provider sets up and removes the sandbox's folders the same way, in a sandbox that may write only them, so `create()`, `resume()` and `destroy()` never follow a link that a command planted.

Commands cannot remove or rename the workspace, home and temp folders, the sandbox's own folder, or any folder above them or above a `filesystem.allowWrite` entry. They also cannot create such a folder when it is missing. So a command that may write a folder above one of these paths cannot move it away and put a folder of links in its place.

`sandbox.fs` reads and writes only regular files: for a named pipe, a socket or a device, `read()`, `readBytes()` and `write()` reject. On macOS this also holds when a command swaps the file for a named pipe during the call.

On Linux, a command can still swap the file for a named pipe at the moment in which the call opens it. Such a call stays open until something opens the other end of the pipe, its `signal` aborts, or the sandbox is destroyed.

`destroy()` stops every open `sandbox.fs` call, and the call rejects. `fs.watch` watches the whole workspace or home folder and reports only the events under the path, so a link in the path cannot point the watch at another folder.

## What it does not protect

### Reads

Commands can read every file except the denied ones, including other projects and, on macOS, other sandboxes' workspaces.

On Linux, a command does not see the folder of another sandbox that exists when the command starts, unless your `dir`, a `filesystem.allowWrite` entry, a folder of your `PATH`, or the Node.js or Bun that runs your process lies in it. When a `filesystem.allowWrite` entry holds that whole sandbox, the command sees your `dir` in it, but no other entry in it. It can still read snapshots, and the workspace that a destroyed sandbox left.

List every secret file in `secrets.deny.files`.

On Linux, commands do not see your `/tmp` and `/run`, except what lies in the sandbox's own folders, `dir`, `filesystem.allowWrite`, a folder there that your `PATH` names without `..`, or the folder of the Node.js or Bun that runs your process. When that program lies directly in `/tmp` or `/run`, and your `PATH` does not name that folder, commands see only the program.

### The environment of your processes (macOS)

A command can read the arguments and the environment of every process of your user, including the process that runs the provider, through `sysctl` with `KERN_PROCARGS2`. No Seatbelt rule stops this without stopping every command.

`secrets.deny.env` keeps a variable out of a command's environment, not out of its reach. Start your process without the secrets that commands must not see in its environment, for example by reading them from a file in `secrets.deny.files`.

### Allowed hosts

The proxy compares the host name that a command asks for. It does not open HTTPS, so it does not see what goes through a tunnel. On a content network that serves many sites from one address, a command can reach another site through the tunnel of an allowed one.

A command can send anything it can read to an allowed host. That includes the model hosts that the adapter opens by itself: a command can use them with a key of its own, not only with yours. With `network.allow: "all"`, it can send it to every server on the internet. Allow only the hosts the agent needs.

### Public addresses near you, with `network.allow: "all"`

The proxy knows the addresses of your own computer, and knows another local machine by its private address. It treats a public address of another machine in your network as a public host, as IPv6 addresses often are. A service that listens there and that no firewall closes is open to commands. The same holds for the public address of a router that forwards a port to your computer.

### Unix sockets of your programs in `dir` or a `filesystem.allowWrite` entry

A command can reach a program of yours that listens on a unix socket there, such as Docker or a process manager like Overmind that runs commands outside the sandbox on request.

On macOS, Seatbelt checks the socket's path only when a command connects, so the command moves the socket, or its folder, to its temp folder and connects there.

On Linux, every open socket that a command could connect to when it starts is hidden, anywhere on the host. A command still reaches a socket that your program opens while the command runs, and one that the program opened by a relative path or whose folder was moved since, because the system then does not tell where it is. It also reaches a socket whose path is not valid UTF-8.

It reaches a socket of a program in another network namespace, for example a Docker container that puts its socket into `dir` through a bind mount. It reaches a socket that its program opened through a symbolic link when your user may not enter the folder of that link, or when an earlier command removed or moved the link or closed its folder with `chmod`, because the system names only the path that the program opened.

When two sandboxes use the same `dir`, a command of one reaches a socket that a command of the other opens there. Keep such sockets outside `dir` and the `filesystem.allowWrite` entries.

### Named pipes of your programs (Linux)

A command can write into and read from a named pipe (FIFO) that the file modes let your user open, anywhere on the host except in `/tmp` and `/run`, also when `filesystem.denyWrite` names it: Linux does not apply a read-only mount to pipes, and has no list of them. A program of yours that runs what it reads from such a pipe then runs it outside the sandbox. Put the pipe, or its folder, on `secrets.deny.files`.

### vsock (Linux)

Virtual machines talk to their host over vsock sockets, which a network of its own does not close. A command can connect to them, also when the policy denies network. This matters when your computer is a virtual machine whose host has a vsock service, when it runs virtual machines with one, or when a program on it listens on vsock.

Linux versions that have the file `/proc/sys/net/vsock/child_ns_mode` can close it for new networks: run `sudo sysctl net.vsock.child_ns_mode=local` before you start the app. The setting stays until the next restart and holds for containers too.

### Your folder with `dir`

A command can change every file there that `filesystem.denyWrite` does not name, including `.git/hooks`, `.git/config` and other files that your own tools run later. See [Your code: clone or direct mount](/tanstack-ai-adapters/sandbox-native/your-code/).

### A folder on the way to a `filesystem.denyWrite` entry that does not exist yet (macOS)

A command cannot rename an existing folder above an entry, but where the folder is missing, it can move a prepared folder into its place, for example `.github` with a `workflows` folder inside for the entry `.github/workflows`.

It can also put a link there. Later sandboxes then protect the folder that the link leads to and keep the link in place, until you remove it. Name the folder itself, here `.github`, when that matters.

### A `filesystem.allowWrite` entry inside `dir` or inside another entry that is replaced

The relative `filesystem.denyWrite` entries apply to the folder that the entry reaches at `create()`. When a link is on the entry's path, a command can put a folder with a denied file in place of the link. On macOS it can also move such a folder to an entry that does not exist yet. On Linux it can make the entry again with a denied file when your own tools remove the entry while the sandbox lives.

### Other sandboxes with `baseDir` inside `dir` or a `filesystem.allowWrite` entry

`sandbox.fs` can write the home folder of another sandbox in `dir`. On macOS, a command can also move a folder above the `baseDir` of another provider, or that `baseDir` itself, to its temp folder, write to the sandboxes in it and move it back. Keep `baseDir` outside, as by default, when several sandboxes run at once.

### Processes that leave their group (macOS)

A process that calls `setsid()`, for example through Perl or Node's `spawn()` with `detached: true`, escapes the group stop and survives `destroy()`. macOS offers no way to find the processes of one Seatbelt sandbox without native code, so the provider cannot stop it. While it holds the output of its command open, `exec()` resolves only when it ends, also after `destroy()`.

Such a process keeps the rights of its profile. It can read every file that is not denied, write the workspace when that stays (`dir`, or `removeOnDestroy: false`), write the `filesystem.allowWrite` folders, and use the Keychain with `keychain: true`.

Without `network.allowLocalBinding` and `trustd`, it has no network: `destroy()` closes its proxy channel, and its profile allows no other connection. With `trustd: true`, it can still have `trustd` send data to any host. With `network.allowLocalBinding`, the process keeps its listeners and its direct connections to every port of your Mac, and with `publishPorts` those on the published ports.

The port of that channel stays bound in your process until 64 more sandboxes of the same provider are destroyed, so no other listener can take it meanwhile. After that, or after your process exits, a later channel or another program may listen on the same loopback port, and the process can connect to it.

### Locked files (macOS)

`destroy()` removes a file that a command locked in the sandbox's own folders, with an access control list (ACL) or with the flags `uchg` and `uappnd`. With `removeOnDestroy: true`, it also removes a file in `dir` that an ACL keeps from being deleted.

It keeps a file in `dir` with the flag `uchg`, which Finder shows as Locked, because you may have locked it yourself. It also keeps a locked file that has a second hard link, because unlocking it would unlock the other name too.

When such a file is in a folder that `destroy()` has to remove, it rejects and names the file. Run `chflags -R nouchg,nouappnd` on the folder, remove an ACL with `chmod -N <file>`, and call `destroy()` again. Do not use `chmod -RN`: it follows links, so it can change files outside the folder.

### Links that are already there

On macOS, commands cannot change a symbolic link that the path of `dir`, of `baseDir` or of a `filesystem.allowWrite`, `filesystem.denyWrite` or `secrets.deny.files` entry leads through, unless the provider drops the `allowWrite` entry, so every later sandbox gets the same folders and files. On Linux, `create()` refuses a path that leads through a symbolic link in a folder that commands may write, and names the link. The same holds for the folder of the provider's records, so set `XDG_STATE_HOME` to the real path when it is behind such a link.

### Other providers' paths

A provider keeps in place only the paths of its own sandboxes. When `filesystem.allowWrite` of one provider holds the `dir` or a `filesystem.allowWrite` entry of another provider, a command of the first can move a folder above that path, or point a link on its way elsewhere. The same holds for an entry in the `dir` of another provider. Give each provider a `dir` and `filesystem.allowWrite` outside the others' `dir` and `filesystem.allowWrite`.

### Case in paths (macOS)

Seatbelt compares the paths in a profile without regard to case, also on a case-sensitive volume. There, a `filesystem.allowWrite` entry also grants a folder whose path differs from it only in case, and the provider drops an entry that differs from the workspace only in case, so the policy's file write deny still holds.

### Other names of the same file (macOS)

A path through `/System/Volumes/Data` counts as the normal path. A path through `/.vol` or `/.nofollow` does not: such an entry of `secrets.deny.files` or `filesystem.denyWrite` protects nothing. And the provider does not see that such an entry of `filesystem.allowWrite` lies in `dir` or in another entry, so a command can put a link there that opens another folder to later sandboxes. Write the normal path.

### Files that your system runs later

A command that may write `~/Library` on macOS or `~/.config` on Linux can add a program there that starts at your next login, outside the sandbox, for example in `~/Library/LaunchAgents` or `~/.config/autostart`. Allow only the folders that the agent needs, or name these in `filesystem.denyWrite`.

### launchd's list of services (macOS)

Commands can read the services that launchd runs, for example with `launchctl print system`. A Seatbelt profile cannot deny this: `launchctl` talks to launchd over the bootstrap port, not over a Mach lookup that a profile controls. It refuses to start, stop or change a service for a command, and `open`, `at` and `crontab` fail too.

### Other tools than HTTP

There is no SOCKS proxy, so `git` over SSH does not work. Use HTTPS.

### The temp folder (macOS)

Programs that ignore `TMPDIR` and write to the per-user temp folder, such as `mktemp` without a template, fail.

### Secrets that you pass

A command can read a secret that it gets through `passEnv` or `env`, such as the login of the agent, and send it to an allowed host. Pass only what the agent needs, and give a token only the rights it needs.

## How fast it is

On an Apple Silicon Mac, a command takes about 15 ms (median of 25 runs of `true`), and a `sandbox.fs` call 10 to 17 ms (median of 25 calls of each method). Most of it is `sandbox-exec` itself.

On Linux, a command takes about 30 ms under Node.js and 18 ms under Bun, and about 10 ms without network, because then it needs no relay (medians of 25 runs of `true` in a Debian 13 container on the same Mac). On both, `create()`, `resume()` and `destroy()` each run one more such command for the folders.
