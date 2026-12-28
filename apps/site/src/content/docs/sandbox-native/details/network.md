---
title: Network in detail
description: The proxy, blocked requests, published ports and resumed sandboxes.
sidebar:
  label: Network
---

[Network access](/tanstack-ai-adapters/sandbox-native/network/) and [Open a server](/tanstack-ai-adapters/sandbox-native/ports/) show how to use the options.

## Allowed hosts

Commands reach the network only through a proxy in your process. It forwards a request when one of these allows the host:

- **The harness adapter.** A sandbox allows the model hosts of the adapter that creates it, so the agent works without an entry. The provider knows Claude Code, Codex and Grok Build. For any other adapter, such as OpenCode, list the model hosts yourself.
- **`network.allow` with a list.** `hosts` has lists for common tools: `claudeCode`, `codex`, `github`, `grokBuild` and `npm`. Combine them with your own entries, for example `allow: [...hosts.npm, ...hosts.github, "*.example.com"]`.
- **`network.allow: "all"`.** It allows every public host on every port. It never allows an address of your own computer, or a private, link-local or cloud metadata address, also not through a name that resolves to one.

## Connections

The proxy serves at most 512 connections of a sandbox at once, and closes every further one at once. A connection that is open on both sides may stay quiet for as long as it likes. When one side has ended it, the proxy closes it once nothing more has arrived for 5 to 10 minutes. It waits longer while the client still has to read what arrived. When the proxy stops a quiet connection or an upload, both sides see a normal end, so a protocol without lengths cannot tell that something is missing.

When a server takes no more bytes for 5 minutes, the proxy stops the upload to it. A request without an answer then gets status 504. An answer that already runs goes on, until nothing more has arrived for 5 to 10 minutes.

## Resumed sandboxes

When you call `resume()` for a sandbox with network access, use the same `network.allow`, `network.allowLocalBinding`, `publishPorts` and, on macOS, `trustd` settings as at creation.

The order of hosts and ports and duplicates do not matter. With a different policy, `resume()` returns `null`. You can still call `destroy()` by ID.

A sandbox keeps the model hosts of the adapter that created it, also after `resume()`. When a thread changes its adapter and keeps its sandbox, list the hosts of the second adapter in `network.allow`. When you create a sandbox before the run with `ensure()`, pass it the `adapterName`, or list the hosts.

## The tool bridge

The bridge middleware lets the agent call your TanStack tools. Claude Code and Codex reach them through a tool bridge that TanStack starts on `127.0.0.1`. The sandbox's proxy forwards requests to that bridge only for the run that started it, and only until the bridge closes. On macOS with `network.allowLocalBinding`, commands of every sandbox can also connect to it directly, see [What the sandbox protects](/tanstack-ai-adapters/sandbox-native/details/protection/#what-the-sandbox-protects). Without the middleware, the bridge stays closed to the sandbox: the agent cannot call your tools, and Claude Code cannot ask your `policy` for approval.

## What the agent learns

The bridge middleware tells the agent about the address that [lists blocked hosts](/tanstack-ai-adapters/sandbox-native/network/#see-what-was-blocked) in a short system prompt, and asks it to tell you which host was blocked and why. With `systemPromptMode: "replace"`, Claude Code gets this text in place of its own prompt when a run has no system prompt, so give such a run one.

## Events for blocked requests

With `network.reportBlocked: true`, a run gets each blocked request as a `sandbox.network.blocked` event, from the start of the bridge middleware until the run ends. These are the limits:

- Without the bridge middleware, `network.reportBlocked` does nothing.
- Runs that use one sandbox at the same time each get the events of the whole sandbox. A subagent with `subagents.sandbox: "inherit"` is such a run: its events also pass through the parent's stream, there with a `subagentRunId`, so the parent's stream shows each request twice.
- Put a middleware that drops or changes these events after the bridge middleware. Before it, the provider cannot count the dropped events as read, and stops at the limit below.
- While the adapter sends nothing and no tool runs, TanStack AI holds an event back until the adapter's next chunk.
- While 1,000 events of a run wait for the reader of its stream, the provider skips further events for that run. `network.onBlocked` still gets these requests.
- Requests that the workspace setup of `withSandbox()` makes give no event, because the setup ends before the bridge middleware starts. `network.onBlocked` gets them.

## Published ports

`ports.connect()` returns the `url` of a server on a port of `publishPorts`. `url` is `http://127.0.0.1:` and the port on your computer. `connect()` does not wait for the server: it also resolves when nothing listens on the port yet, so try the request again until the server answers.

HTTP, WebSockets and every other protocol over TCP work.

`connect()` rejects for a port that you did not list, after `destroy()`, and when the policy denies network. Without `publishPorts` it throws, and `capabilities.ports` is `false`.

The page comes from the agent, so treat it like a website that you do not trust. A browser also sends it the cookies of your other servers on `127.0.0.1`, because cookies do not tell ports apart.

### macOS

The sandbox has no network of its own, so the port on your computer is the same port, and it opens when the server does. Commands may listen on it and connect to it, and on no other port.

- Let the server listen on `127.0.0.1`, as in [Open a server](/tanstack-ai-adapters/sandbox-native/ports/). Some dev servers listen only on `::1` by default, and `url` does not reach them there. A server on `0.0.0.0` is open to your network unless a firewall stops it, because Seatbelt cannot limit a listener to loopback.
- Give each sandbox its own ports. Two servers cannot share one, and `url` leads to whichever program has it. When a program of your computer has the port, commands can connect to that program. They can also take the port before it.
- A process that outlives `destroy()` keeps the port, see [What it does not protect](/tanstack-ai-adapters/sandbox-native/details/protection/#what-it-does-not-protect).
- Commands cannot watch a folder for changes through macOS. For hot reload, let the dev server look at the files itself, in Vite with `server.watch.usePolling: true`.

### Linux

Every command has a network of its own, so the port on your computer is a free one on `127.0.0.1`. It opens with the first `connect()` and closes with `destroy()`.

- The server may listen on `127.0.0.1`, `::1` or every address. Your network cannot reach it. Every program of your computer can.
- For each new connection, the provider asks the running commands which of them has a server on the port, and takes the newest one. When none has, it closes the connection. It serves at most 512 connections to a port at once, and closes every further one. A client that closed its connection normally keeps its place until the server sends something or ends its side, or its command ends. A command that does not answer, for example because it is stopped, delays a connection by 5 seconds. The provider asks for 15 seconds at most, and then closes the connection. It can stop earlier when the client resets the connection. A client that closes its connection normally can still reach the server in this time.
- The port `61080` is refused, because every command has its proxy there.

### Commands that call their own server

A command that calls its own server gets status 403 from the proxy, because the proxy forwards to no loopback address. `curl --noproxy '*'` calls the server directly.
