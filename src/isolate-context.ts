import type { AgentOs, CodeEvaluationResult } from "@rivet-dev/agentos";
import type { IsolateContext, NormalizedError } from "@tanstack/ai-code-mode";
import { z } from "zod";

import { guestProgram } from "./guest-program.ts";

const outcomeSchema = z.discriminatedUnion("success", [
  z.object({ success: z.literal(true), value: z.any().optional() }),
  z.object({
    error: z.object({
      message: z.string(),
      name: z.string(),
      stack: z.string().exactOptional(),
    }),
    success: z.literal(false),
  }),
]);

const limitErrors = new Map<string, NormalizedError>([
  [
    "execution_timed_out",
    { message: "Execution timed out", name: "TimeoutError" },
  ],
  [
    "execution_heap_limit_exceeded",
    { message: "Memory limit exceeded", name: "MemoryLimitError" },
  ],
]);

const readOutcome = ({ error, stderr = "", value }: CodeEvaluationResult) => {
  if (!error) {
    return outcomeSchema.parse(JSON.parse(z.string().parse(value)));
  }

  const message = stderr.trim();

  return {
    error: limitErrors.get(error.code) ?? {
      message: message === "" ? error.message : message,
      name: error.name,
    },
    success: false as const,
  };
};

const readLogs = (stdout = "") =>
  stdout
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      try {
        return z.string().parse(JSON.parse(line));
      } catch {
        return line;
      }
    });

const abortError = ({ reason }: AbortSignal) => ({
  message: reason instanceof Error ? reason.message : "Execution was aborted",
  name: "AbortError",
});

const disposedError = {
  message: "Context has been disposed",
  name: "DisposedError",
};

/**
 * Runs programs in one agentOS VM.
 *
 * @param options - The VM, its tool names, and the limits of a program.
 * @returns A context that owns the VM.
 */
export const createAgentOsIsolateContext = (options: {
  names: string[];
  releaseToolCalls: () => void;
  timeout: number;
  vm: AgentOs;
}) => {
  const { names, releaseToolCalls, timeout, vm } = options;
  let disposed = false;

  const run = async (code: string, signal?: AbortSignal) => {
    try {
      const result = await vm.javascript.evaluate(guestProgram, {
        inputs: { code, names },
        output: { capture: "all" },
        timeoutMs: timeout,
        ...(signal && { signal }),
      });

      return { ...readOutcome(result), logs: readLogs(result.stdout) };
    } catch (error) {
      const { message, name } =
        error instanceof Error ? error : new Error(String(error));

      return { error: { message, name }, logs: [], success: false as const };
    }
  };

  const context: IsolateContext = {
    dispose: async () => {
      disposed = true;

      releaseToolCalls();

      await vm.dispose();
    },
    execute: async (code, { signal }: { signal?: AbortSignal } = {}) => {
      const result = await run(code, signal);

      if (result.success) {
        return result;
      }

      if (signal?.aborted === true) {
        return { ...result, error: abortError(signal) };
      }

      return disposed ? { ...result, error: disposedError } : result;
    },
  };

  return context;
};
