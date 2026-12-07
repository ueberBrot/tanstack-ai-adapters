# @ueberbrot/tanstack-ai-isolate-agentos

Run [TanStack AI Code Mode](https://tanstack.com/ai) programs in a local Linux VM with files, a shell and Python. The VM comes from [agentOS](https://github.com/rivet-dev/agentos) and runs on your own server, so you need no cloud account.

> [!WARNING]
> This is an early release. It uses agentOS 0.5.0-rc.6, which is a pre-release. Until 1.0, a new minor version such as 0.2.0 can contain breaking changes. The [releases](https://github.com/ueberBrot/tanstack-ai-isolate-agentos/releases) list them.

This is a community package. It is not affiliated with TanStack or Rivet.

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
| You need Windows, Alpine Linux or a stable release | `@tanstack/ai-isolate-quickjs`. This package uses a release candidate of agentOS 0.5. |

A small program takes about 13 ms here and 0.5 ms in QuickJS. Twenty programs at once use about 430 MB here and 60 MB in QuickJS. For heavy computation, agentOS is 6 to 9 times as fast as QuickJS. See the [benchmarks](bench/README.md).

## Install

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

Programs use `fetch` for requests. Python works too, but in agentOS 0.5.0-rc.6 it cannot access the internet when a program starts it. Load the data with `fetch`, save it to a file and read that file in Python.

## Good to know

- A shell command that a program starts sometimes hangs until the timeout. We saw this in up to 4% of our test runs and [reported it](https://github.com/rivet-dev/agentos/pull/2166).
- The package works in Node.js and Bun. A short Bun script must call `process.exit()` at the end, because it does not stop on its own.
