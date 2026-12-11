import { format } from "node:util";

import { AgentOs } from "@rivet-dev/agentos";
import type { AgentOsLimits, AgentOsOptions } from "@rivet-dev/agentos";
import type { IsolateDriver, ToolBinding } from "@tanstack/ai-code-mode";
import { z } from "zod";

import { createAgentOsIsolateContext } from "./isolate-context.ts";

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

const maximumResponseBytes = 16_000_000;
const minimumMemoryLimit = 16;

const toolCallSchema = z.object({ args: z.string(), name: z.string() });

const runTool = async (
  bindings: Map<string, ToolBinding>,
  { args, name }: z.infer<typeof toolCallSchema>
) => {
  try {
    const binding = bindings.get(name);

    if (!binding) {
      throw new Error(`Unknown tool: ${name}`);
    }

    return JSON.stringify({ value: await binding.execute(JSON.parse(args)) });
  } catch (error) {
    return JSON.stringify({
      error: format("%s", error instanceof Error ? error.message : error),
    });
  }
};

// WARNING: agentOS escapes the response again, and one message above 16 MiB breaks every running VM.
const isTooLarge = (response: string) =>
  response.length > maximumResponseBytes ||
  Buffer.byteLength(JSON.stringify(response)) > maximumResponseBytes;

const callTool = async (
  bindings: Map<string, ToolBinding>,
  toolCall: z.infer<typeof toolCallSchema>
) => {
  const response = await runTool(bindings, toolCall);

  return isTooLarge(response)
    ? JSON.stringify({ error: "Tool result is too large (limit: 16 MB)" })
    : response;
};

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

/**
 * Creates a TanStack AI Code Mode driver that runs code in agentOS.
 *
 * @param config - Default limits and VM options.
 * @returns A driver that starts a new VM for every context.
 */
export const createAgentOsIsolateDriver: (
  config?: AgentOsIsolateDriverConfig
) => IsolateDriver = (config = {}) => ({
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

    const tools = new Map(Object.entries(bindings));
    const disposal = Promise.withResolvers<string>();

    const vm = await AgentOs.create({
      ...config.vm,
      hostFunctions: {
        tanstack: {
          call: {
            execute: async (toolCall) =>
              await Promise.race([callTool(tools, toolCall), disposal.promise]),
            inputSchema: toolCallSchema,
          },
        },
      },
      limits: createLimits(config.vm?.limits, { memoryLimit, timeout }),
    });

    return createAgentOsIsolateContext({
      names: [...tools.keys()],
      releaseToolCalls: () => {
        disposal.resolve(
          JSON.stringify({ error: "Context has been disposed" })
        );
      },
      timeout,
      vm,
    });
  },
});
