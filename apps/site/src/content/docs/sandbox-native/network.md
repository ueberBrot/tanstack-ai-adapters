---
title: Network access
description: Choose the hosts that commands can reach, and see what was blocked.
---

Commands reach the network only through a proxy that runs in your app. The proxy forwards a request when the host is allowed.

## What is open from the start

A sandbox allows the model hosts of the adapter that creates it, so the agent works without an entry. This holds for Claude Code, Codex and Grok Build. For every other agent, list the model hosts yourself.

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

`allow: "all"` opens every public host. It never opens the addresses of your own computer, and no private, link-local or cloud metadata address. It does open another machine in your network when that machine has a public address.

:::caution[An allowed host can receive everything that a command can read]
This includes the model hosts. The proxy checks the name of the host. It does not look into HTTPS. Allow only the hosts that the agent needs.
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

Then commands reach nothing, also not the model host. An agent that runs in the sandbox needs its model, so use this only for commands that you run yourself.

## See what was blocked

A command gets status 403 and the reason. Your app gets the same through `network.onBlocked`:

```ts
seatbeltSandbox({
  network: {
    onBlocked: ({ sandboxId, host, port, reason }) => {
      console.warn(`${sandboxId}: ${host}:${port} was blocked: ${reason}`);
    },
  },
});
```

A command can also ask for the last 20 blocked hosts of its own sandbox. The bridge middleware tells the agent about this address:

```bash
curl -s http://tanstack-sandbox.internal/blocked
```

## Show blocked hosts in your chat

Set `network.reportBlocked: true` and use the bridge middleware. Each blocked request then arrives as an event in the stream of the run:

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

The README lists [the limits of these events](https://github.com/ueberBrot/tanstack-ai-adapters/blob/main/packages/sandbox-native/README.md#network-access).

## Run tests that start a server

Without an option, a command cannot call a server on `127.0.0.1`. Set `network.allowLocalBinding: true` when a test suite starts its own server and calls it.

:::caution[On macOS, this option opens more than the test server]
Commands can then connect to every port of your Mac, for example your local databases. Their own servers can be reachable from your network. On Linux, each command has its own loopback, so the rest of your computer stays closed.
:::

## Resume a sandbox

Use the same network settings, the same `publishPorts` and the same `trustd` as at the creation. With other settings, `resume()` returns `null`.

## What does not work

There is no SOCKS proxy, so `git` over SSH does not work. Use HTTPS.
