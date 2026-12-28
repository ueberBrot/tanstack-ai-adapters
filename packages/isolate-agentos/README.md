# @ueberbrot/tanstack-ai-isolate-agentos

Run [TanStack AI Code Mode](https://tanstack.com/ai) programs in a local Linux VM with files, a shell and Python. The VM comes from [agentOS](https://github.com/rivet-dev/agentos) and runs on your own server. You need no cloud account.

> [!WARNING]
> You cannot install this package yet, because it is not on npm. It uses a pre-release of agentOS, and some bugs there can stop all running VMs. Work on this package is paused until agentOS fixes them. See [Known agentOS issues](#known-agentos-issues).

To run coding agents in a sandbox today, use [`@ueberbrot/tanstack-ai-sandbox-native`](../sandbox-native/README.md).

## When to use it

Use this package if the code that the model writes needs more than JavaScript:

- Read and write files, for example to build a report in several steps
- Run shell commands such as `grep`, `sed` and `tar`
- Analyze data in Python with NumPy and pandas
- Load data from the internet, if you allow it

Use another driver in these cases:

| Your case | Better choice |
| --- | --- |
| The code only calls tools and reshapes the results | `@tanstack/ai-isolate-quickjs`. It is faster and uses less memory. |
| Many strangers run code on one server | A cloud sandbox such as E2B or Daytona. All agentOS VMs share one process by default, so a crash stops all of them. |
| You need Windows, Alpine Linux or a stable release | `@tanstack/ai-isolate-quickjs`. agentOS does not support the first two, and this package uses a pre-release of it. |

A small program takes about 13 ms here and 0.5 ms in QuickJS. Twenty programs at once use about 430 MB here and 60 MB in QuickJS. For heavy computation, agentOS is 6 to 9 times as fast as QuickJS. See the [benchmarks](bench/README.md).

## Install

This command will work after the first release:

```bash
pnpm add --allow-build=cbor-extract @tanstack/ai @tanstack/ai-code-mode @ueberbrot/tanstack-ai-isolate-agentos zod
```

`cbor-extract` is a dependency of agentOS with an install script. Without the flag, pnpm 12 stops with `ERR_PNPM_IGNORED_BUILDS`. npm and Bun do not need the flag.

## Usage

This example also needs `@tanstack/ai-anthropic`.

```ts
import { chat, toolDefinition } from "@tanstack/ai";
import { anthropicText } from "@tanstack/ai-anthropic";
import { createAgentOsCodeMode } from "@ueberbrot/tanstack-ai-isolate-agentos";
import { z } from "zod";

const getSales = toolDefinition({
  name: "getSales",
  description: "Get the sales of a month",
  inputSchema: z.object({ month: z.number() }),
  outputSchema: z.array(z.number()),
}).server(({ month }) => [month * 100, month * 250]);

const { systemPrompt, tools } = createAgentOsCodeMode({ tools: [getSales] });

const stream = chat({
  adapter: anthropicText("claude-sonnet-5-5"),
  messages: [{ role: "user", content: "What is the median sale in May?" }],
  systemPrompts: [systemPrompt],
  threadId: "sales",
  tools,
});
```

`createAgentOsCodeMode` takes the same options as `createCodeMode`, without `driver`. It also tells the model what the VM can do. Every program gets a new VM, so files from earlier programs are gone.

## Internet access

Programs have no internet access by default. Allow single addresses with `vm.permissions.network`:

```ts
createAgentOsCodeMode({
  tools: [getSales],
  vm: {
    permissions: {
      network: {
        default: "deny",
        rules: [
          {
            mode: "allow",
            patterns: ["dns://example.com", "tcp://example.com:443"],
          },
        ],
      },
    },
  },
});
```

With `network: "allow"`, programs can open every public address. They can then also send the results of your tools to any server, so prefer a list of addresses.

## Good to know

- A shell command that a program starts sometimes hangs until the timeout. We saw this in up to 4% of our test runs and [reported it](https://github.com/rivet-dev/agentos/pull/2166).
- A tool result or tool error above 16 MB reaches the program as the error "Tool result is too large (limit: 16 MB)". agentOS escapes every tool response once more, and one message above 16 MiB breaks every running VM.
- Python has no internet access when a program starts it. We [reported it](https://github.com/rivet-dev/agentos/issues/2170). Use `fetch` instead.
- `v8HeapLimitMb` does not limit `WebAssembly.Memory` ([#2181](https://github.com/rivet-dev/agentos/issues/2181)).
- Python stops after 30 s of CPU time, even with a higher `cpuTimeLimitMs` ([#2183](https://github.com/rivet-dev/agentos/issues/2183)).
- A tool with arguments above 256 KiB runs, but the program gets an error ([#2186](https://github.com/rivet-dev/agentos/issues/2186)).
- The package works in Node.js and Bun. A short Bun script must call `process.exit()` at the end, because it does not stop on its own.

## Known agentOS issues

We found bugs in agentOS while we built this package, and we reported them. These can stop the sidecar, the process that runs all VMs:

- [#2167](https://github.com/rivet-dev/agentos/issues/2167): A lone surrogate in a string crashes the sidecar.
- [#2168](https://github.com/rivet-dev/agentos/issues/2168): The result of a host function above 16 MiB breaks all running VMs.
- [#2169](https://github.com/rivet-dev/agentos/issues/2169): `v8HeapLimitMb` below 10 crashes the sidecar.
- [#2180](https://github.com/rivet-dev/agentos/issues/2180): Many large results of host functions at once crash the sidecar.

GitHub shows [all issues that we reported](https://github.com/rivet-dev/agentos/issues?q=is%3Aissue%20author%3AueberBrot) and their state.

## Versions and license

Until version 1.0, a new minor version such as 0.2.0 can contain breaking changes. The [releases](https://github.com/ueberBrot/tanstack-ai-adapters/releases) list them.

This is a community package. It is not affiliated with TanStack or Rivet. The license is [ISC](LICENSE).
