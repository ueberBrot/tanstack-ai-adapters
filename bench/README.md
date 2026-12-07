# Benchmarks

We compare this package with the TanStack AI drivers that also run on your own machine. Cloud drivers such as E2B, Daytona and Cloudflare are not included, because there the network decides most of the time.

## Results

Median of 9 rounds. Lower is better.

|  | agentOS | QuickJS | Node | agentOS on Bun | QuickJS Bun |
| --- | --- | --- | --- | --- | --- |
| First program, with loading the driver | 255 ms | 124 ms | 134 ms | 167 ms | 148 ms |
| Small program | 13 ms | 0.5 ms | 1.4 ms | 14 ms | 0.6 ms |
| 1 tool call | 18 ms | 0.4 ms | 1.5 ms | 18 ms | 0.6 ms |
| 20 tool calls, one after another | 42 ms | 1.1 ms | 2.2 ms | 41 ms | 1.4 ms |
| 20 tool calls at once, 50 ms each | 86 ms | 54 ms | 1074 ms | 87 ms | 55 ms |
| Compute fib(30) | 22 ms | 196 ms | 14 ms | 22 ms | 820 ms |
| Sort and sum 50,000 records | 38 ms | 247 ms | 31 ms | 39 ms | 732 ms |
| 20 small programs at once | 160 ms | 6.7 ms | 18 ms | 156 ms | 11 ms |
| Memory with 20 running programs | 426 MB | 59 MB | 75 MB | 443 MB | 65 MB |

Measured on December 7, 2026 in Docker on an Apple M1 Max, with Linux on arm64, 4 CPUs and 4 GB of memory. Other programs ran on the same machine. Three full runs gave similar medians, and the largest difference was below 30%.

| Column | Package | Runtime |
| --- | --- | --- |
| agentOS | this package with agentOS 0.5.0-rc.6 | Node.js 24.23.0 and Bun 1.4.5 |
| QuickJS | `@tanstack/ai-isolate-quickjs` 1.1.0 | Node.js 24.23.0 |
| Node | `@tanstack/ai-isolate-node` 1.1.0 | Node.js 24.23.0 |
| QuickJS Bun | `@tanstack/ai-isolate-quickjs-bun` 1.1.0 | Bun 1.4.5 |

## What the numbers mean

- agentOS adds about 13 ms to each program, because every program gets a new VM. If the model needs 3 seconds to answer, that is less than 0.5% of the wait.
- agentOS needs the most memory. This matters if many programs run at once on a small server.
- agentOS and Node compile JavaScript to machine code. QuickJS does not, so it is slower at heavy computation.
- The Node driver runs tool calls one after another, even with `Promise.all`. With slow tools, this costs more time than the VM of agentOS.

## Run the benchmarks

You need Docker with at least 4 GB of free memory. Close other programs first, because they change the numbers.

```bash
vp run bench
```

This takes about 4 minutes and prints a table with the median, the minimum and the maximum.

## How we measure

- Each round starts a new process for every driver. The order of the drivers changes in each round.
- Each measurement includes the time to create the context, run the program and remove the context. The first program also includes the time to load the driver.
- Ten small programs run as a warmup before the other measurements.
- The benchmark stops if a program returns a wrong result, so a fast error cannot count as a good time.
- For the memory, 20 programs wait in a tool call at the same time. We add up the memory of the process and all its child processes, and subtract the memory from before the driver was loaded.
- No language model takes part. Every driver runs the same fixed programs from [`worker.ts`](worker.ts).
