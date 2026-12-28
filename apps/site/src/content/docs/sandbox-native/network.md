---
title: Network access
description: Choose the hosts that commands can reach, and see what was blocked.
---

Commands reach the network through a proxy that runs in your app. The proxy forwards a request when the name of the host is allowed. [The limits](/tanstack-ai-adapters/sandbox-native/limits/) name the ways around it.

## What is open from the start

When an adapter creates a sandbox, its model hosts are already allowed. You do not have to list them. This holds for Claude Code, Codex and Grok Build. For every other agent, list the model hosts yourself.

Everything else is closed.

## Allow more hosts

```ts
import {
  hosts,
  seatbeltSandbox,
} from "@ueberbrot/tanstack-ai-sandbox-native/seatbelt";

const provider = seatbeltSandbox({
  network: { allow: [...hosts.npm, ...hosts.github, "*.example.com"] },
});
```

| Entry | What it allows |
| --- | --- |
| `api.github.com` | This host, on every port |
| `*.example.com` | All subdomains, but not `example.com` itself |
| An IP address | This address |
| `...hosts.npm` | The hosts of a tool. There are lists for `claudeCode`, `codex`, `github`, `grokBuild` and `npm`. |

`allow: "all"` opens every public host. It never opens the addresses of your own computer, private addresses, link-local addresses or cloud metadata addresses. It does open another machine in your network when that machine has a public address.

On Linux, the proxy does not know an IPv6 address that only a `local` route gives to your computer. Do not use `"all"` on such a computer.

:::caution[An allowed host can receive everything that a command can read]
This includes the model hosts. The proxy checks the name of the host and does not look into HTTPS. When many sites share one address, a command can reach another site through an allowed one. Allow only the hosts that the agent needs.
:::

## Close the network

```ts
const sandbox = defineSandbox({
  id: "my-project",
  policy: { capabilities: { network: "deny" } },
  provider: seatbeltSandbox(),
  workspace: { source: { type: "none" } },
});
```

Then commands get no proxy, so they reach no website and no model host. Unix sockets in the folders of the sandbox still work. On Linux, [vsock](/tanstack-ai-adapters/sandbox-native/linux/#close-vsock) stays open too. An agent that runs in the sandbox needs its model, so use this only for commands that you run yourself.

## See what was blocked

A command gets status 403 and the reason. Your app can get the same through `network.onBlocked`:

```ts
seatbeltSandbox({
  network: {
    onBlocked: ({ sandboxId, host, port, reason }) => {
      console.warn(`${sandboxId}: ${host}:${port} was blocked: ${reason}`);
    },
  },
});
```

Use it to see what is missing on your list, not as a complete record. While 100 calls of your function are not done, the provider skips more calls.

A command can also ask for the last 20 blocked hosts of its own sandbox. The bridge middleware tells the agent about this address:

```bash
curl -s http://tanstack-sandbox.internal/blocked
```

## Show blocked hosts in your chat

Set `network.reportBlocked: true` and use the bridge middleware. Blocked requests then arrive as events in the stream of the run. The value of an event has the type `BlockedRequest`, which both modules export:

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

The setup of the workspace gives no events, and the provider skips events while 1,000 of them wait. [Network in detail](/tanstack-ai-adapters/sandbox-native/details/network/#events-for-blocked-requests) lists all limits of these events.

## Run tests that start a server

Set `network.allowLocalBinding: true` when a test suite starts its own server and calls it on `127.0.0.1`.

- **macOS.** Without the option, commands can neither listen on a port nor call one, except the ports in `publishPorts`.
- **Linux.** Each command has its own loopback and can always listen on it. But its requests go to the proxy, which refuses them. With the option, they go to the server directly.

:::caution[On macOS, this option opens more than the test server]
Commands can then connect to every port of your Mac, for example to your local databases. They can also use the hosts that another sandbox allows, and the tool bridges of other runs. Their own servers can be reachable from your network. On Linux, your computer stays closed.
:::

## Resume a sandbox

To resume a sandbox, use the same `network.allow`, `network.allowLocalBinding`, `publishPorts` and `trustd` that you created it with. With other values, `resume()` returns `null`, unless the policy of the sandbox denied the network.

A sandbox keeps the model hosts of the adapter that created it. When a thread changes to another adapter, list the hosts of the second one in `network.allow`. When you create a sandbox with `ensure()` before the run, pass it the `adapterName`.

## What does not work

There is no SOCKS proxy, so `git` over SSH does not work. Use HTTPS.
