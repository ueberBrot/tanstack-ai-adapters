# Benchmarks

We compare this package with the TanStack AI drivers that also run on your own machine. Cloud drivers such as E2B, Daytona and Cloudflare are not included, because there the network decides most of the time.

## Results

Median of 9 rounds. Lower is better.

|                                        | agentOS | QuickJS | Node    |
| -------------------------------------- | ------- | ------- | ------- |
| First program, with loading the driver | 260 ms  | 129 ms  | 134 ms  |
| Small program                          | 14 ms   | 0.5 ms  | 1.5 ms  |
| 1 tool call                            | 19 ms   | 0.4 ms  | 1.6 ms  |
| 20 tool calls, one after another       | 50 ms   | 1.1 ms  | 2.4 ms  |
| 20 tool calls at once, 50 ms each      | 90 ms   | 53 ms   | 1063 ms |
| Compute fib(30)                        | 23 ms   | 197 ms  | 12 ms   |
| Sort and sum 50,000 records            | 40 ms   | 241 ms  | 32 ms   |
| 20 small programs at once              | 161 ms  | 6.6 ms  | 17 ms   |
| Memory with 20 running programs        | 435 MB  | 58 MB   | 74 MB   |

Measured on December 11, 2026 in Docker on an Apple M1 Max, with Linux on arm64, 4 CPUs and 4 GB of memory. Other programs ran on the same machine. The table shows the run with the smallest spread of three full runs. In the other two runs, other programs used several CPUs and made some medians more than twice as slow.

| Column  | Package                              | Runtime         |
| ------- | ------------------------------------ | --------------- |
| agentOS | this package with agentOS 0.5.0-rc.6 | Node.js 24.23.0 |
| QuickJS | `@tanstack/ai-isolate-quickjs` 1.1.0 | Node.js 24.23.0 |
| Node    | `@tanstack/ai-isolate-node` 1.1.0    | Node.js 24.23.0 |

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
