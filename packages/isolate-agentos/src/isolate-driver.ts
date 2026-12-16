import { AgentOs } from "@rivet-dev/agentos";
import type { AgentOsLimits, AgentOsOptions } from "@rivet-dev/agentos";
import type {
  IsolateDriver,
  NormalizedError,
  ToolBinding,
} from "@tanstack/ai-code-mode";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Formatter from "effect/Formatter";
import * as HttpBody from "effect/http/HttpBody";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import { z } from "zod";

import { makeAgentOsIsolateContext } from "./isolate-context.ts";

/** A log level of agentOS. */
export type AgentOsLogLevel =
  | "debug"
  | "error"
  | "info"
  | "off"
  | "trace"
  | "warn";

/** Options for {@link createAgentOsIsolateDriver}. */
export interface AgentOsIsolateDriverConfig {
  /**
   * How much agentOS logs to stderr. Defaults to `AGENTOS_LOG_LEVEL`, or `error`
   * if it is not set. All VMs share one agentOS process, so the first VM decides.
   */
  logLevel?: AgentOsLogLevel;
  /**
   * Memory limit for each JavaScript process in the VM, in MB. At least 16.
   * Defaults to 128. Python has its own limits in `vm.limits.python`.
   */
  memoryLimit?: number;
  /** Time limit for a program in ms. Defaults to 30000. */
  timeout?: number;
  /**
   * Options for the agentOS VM, such as permissions, mounts and limits. Programs
   * have no internet access unless `permissions.network` allows it. Programs and
   * tool calls need the Node.js module `child_process`, so do not block it.
   */
  vm?: Omit<AgentOsOptions, "hostFunctions">;
}

const agentOsMessageLimitBytes = 16_000_000;
const minimumMemoryLimit = 16;

const toolCallSchema = z.object({ args: z.string(), name: z.string() });

class ToolError extends Data.TaggedError("ToolError")<{
  readonly cause: unknown;
}> {}

type ToolBindings = Record.ReadonlyRecord<string, ToolBinding>;

const runTool = Effect.fnUntraced(function* runTool(
  bindings: ToolBindings,
  { args, name }: z.infer<typeof toolCallSchema>
) {
  const binding = yield* Effect.fromOption(Record.get(bindings, name)).pipe(
    Effect.mapError(
      () => new ToolError({ cause: new Error(`Unknown tool: ${name}`) })
    )
  );

  const value = yield* Effect.tryPromise({
    catch: (cause) => new ToolError({ cause }),
    try: async () => await binding.execute(JSON.parse(args)),
  });

  return yield* Effect.try({
    catch: (cause) => new ToolError({ cause }),
    try: () => JSON.stringify({ value }),
  });
});

const breaksEveryRunningVm = (response: string) =>
  response.length > agentOsMessageLimitBytes ||
  HttpBody.jsonUnsafe(response).contentLength > agentOsMessageLimitBytes;

const tooLargeResponse = JSON.stringify({
  error: "Tool result is too large (limit: 16 MB)",
});

const callTool = (
  bindings: ToolBindings,
  toolCall: z.infer<typeof toolCallSchema>
) =>
  runTool(bindings, toolCall).pipe(
    Effect.catchTag("ToolError", ({ cause }) => {
      const reason = Predicate.isError(cause) ? cause.message : cause;

      return Effect.succeed(
        JSON.stringify({
          error: Predicate.isString(reason) ? reason : Formatter.format(reason),
        })
      );
    }),
    Effect.map((response) =>
      breaksEveryRunningVm(response) ? tooLargeResponse : response
    )
  );

const createLimits = (
  limits: AgentOsLimits | undefined,
  { memoryLimit, timeout }: { memoryLimit: number; timeout: number }
) => ({
  ...limits,
  hostFunctions: {
    ...limits?.hostFunctions,
    defaultTimeoutMs: timeout,
    maxTimeoutMs: Math.max(300_000, timeout * 2),
  },
  jsRuntime: {
    cpuTimeLimitMs: 0,
    ...limits?.jsRuntime,
    v8HeapLimitMb: memoryLimit,
  },
  reactor: {
    operationDeadlineMs: Math.max(30_000, timeout),
    ...limits?.reactor,
  },
});

const createHostFunctions = (
  runtime: ManagedRuntime.ManagedRuntime<never, never>,
  tools: ToolBindings,
  released: Effect.Effect<NormalizedError>
) => {
  const releasedResponse = released.pipe(
    Effect.map(({ message }) => JSON.stringify({ error: message }))
  );

  return {
    tanstack: {
      call: {
        execute: async (toolCall: z.infer<typeof toolCallSchema>) =>
          await runtime.runPromise(
            callTool(tools, toolCall).pipe(Effect.raceFirst(releasedResponse))
          ),
        inputSchema: toolCallSchema,
      },
    },
  };
};

/**
 * Creates a TanStack AI Code Mode driver that runs code in agentOS.
 *
 * @param config - Default limits and VM options.
 * @returns A driver that starts a new VM for every context.
 */
export const createAgentOsIsolateDriver: (
  config?: AgentOsIsolateDriverConfig
) => IsolateDriver = (config = {}) => {
  const runtime = ManagedRuntime.make(Layer.empty);

  return {
    createContext: async ({
      bindings,
      memoryLimit = config.memoryLimit ?? 128,
      timeout = config.timeout ?? 30_000,
    }) => {
      if (memoryLimit < minimumMemoryLimit) {
        throw new RangeError(
          `memoryLimit must be at least ${minimumMemoryLimit} MB`
        );
      }

      process.env["AGENTOS_LOG_LEVEL"] =
        config.logLevel ?? process.env["AGENTOS_LOG_LEVEL"] ?? "error";

      const tools = { ...bindings };

      return await runtime.runPromise(
        makeAgentOsIsolateContext({
          createVm: async (released) =>
            await AgentOs.create({
              ...config.vm,
              hostFunctions: createHostFunctions(runtime, tools, released),
              limits: createLimits(config.vm?.limits, { memoryLimit, timeout }),
            }),
          names: Record.keys(tools),
          runtime,
          timeout,
        })
      );
    },
  };
};
