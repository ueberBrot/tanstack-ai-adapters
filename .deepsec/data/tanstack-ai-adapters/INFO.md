# tanstack-ai-adapters

## What this codebase does

A pnpm monorepo in TypeScript with Effect 4. Its main package, `packages/sandbox-native`, is a public npm library. It runs commands of coding agents in a sandbox on the user's own computer, as a sandbox provider for TanStack AI: `seatbeltSandbox()` uses `/usr/bin/sandbox-exec` on macOS, `bubblewrapSandbox()` uses `/usr/bin/bwrap` on Linux. The small programs in `programs/bubblewrap` run inside bubblewrap and are bundled into the package. `packages/isolate-agentos` is a private package on hold: an isolate driver for TanStack AI's Code Mode on top of agentOS.

There is no web app, no database and no user account.

## Auth shape

The boundary is the sandbox, not a login. These parts hold it:

- `src/seatbelt/profile.ts` writes the Seatbelt profile, `src/bubblewrap/plan/` and `launch.ts` the mounts of bubblewrap.
- `src/net/sharedProxy.ts` is one proxy per provider. Each sandbox gets a channel of its own with the hosts of `network.allow`. `reservedPorts` and `publishedPorts` are shared by all providers of the host process. They keep a sandbox from the proxies, from other channels and from ports of other sandboxes.
- `src/sandbox/bridges.ts` opens a tool bridge on `127.0.0.1` only for the sandbox of the run that started it.
- `src/workspace/files.ts` runs each call of `sandbox.fs` as a small command in a sandbox of its own.
- `src/seatbelt/record.ts` and `src/bubblewrap/record.ts` store a record of each sandbox, with its folders, `removeOnDestroy` and network policy. `resume()` compares the folders and the network policy, `restoreSnapshot()` the network policy, and `fork()` nothing. The record does not hold `secrets.deny.files`, the `filesystem` options or `keychain`: the options of the current provider count.

## Threat model

The attacker is a command in the sandbox: a coding agent that follows a prompt injection, or a malicious dependency that it runs. It may write its workspace, home and temp folders, and it knows this source code. In order of impact, it wants to:

1. run code on the host, or write a file outside its folders;
2. read a denied file, the login Keychain or a denied environment variable;
3. reach a host that `network.allow` does not name, a service on loopback or the local network;
4. reach the files, channel or tool bridge of another sandbox, or change its own stored policy;
5. survive `destroy()`, or keep `destroy()` or the host process from ending.

The host app, its options and the user's own files are trusted.

## Project-specific patterns to flag

- A check on a path and a later use of that path, while a command can swap a folder for a symbolic link in between. This includes `destroy()`, copies and `sandbox.fs.watch`.
- A string from a command or an option that reaches the Seatbelt profile, the arguments of `bwrap` or a shell without being escaped.
- A host or address check that takes another spelling: a trailing dot, mixed case, IPv4 in IPv6, a name that resolves to loopback, or a second DNS answer between check and connect.
- HTTP framing in `src/net/http` where the proxy and the server could disagree about the end of a request.
- A process, port, socket, mount or folder that stays after an abort, a failed `create()` or `destroy()`.

## Known false-positives

- Commands may read every file except those in `secrets.deny.files`. On Linux they also do not see `/tmp`, `/run` and the records of the sandboxes, apart from what the docs name. `protection.md` ("What it does not protect") and `linux.md` in `apps/site/src/content/docs/sandbox-native/details/` list this and the other accepted limits. Report a finding there only when the code does less than these pages say.
- `exec` and `spawn` take a shell command from the caller. That is the purpose of the package.
- `packages/*/test`, `lint` and `packages/isolate-agentos/bench` hold attacks, fake secrets and servers on purpose. They are not published.
- `.agents` and `.claude` hold third-party skills, not product code.
- Most candidates of `insecure-crypto` are a word that holds `des`, such as `destroy` or `includes`, which the matcher takes for the cipher DES.
