import type { AgentOs, CodeEvaluationResult } from "@rivet-dev/agentos";
import type {
  ExecutionResult,
  IsolateContext,
  NormalizedError,
} from "@tanstack/ai-code-mode";
import { Option, Schema } from "effect";

import { guestProgram } from "./guest-program.ts";

const decodeOutcome = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({
        success: Schema.Literal(true),
        value: Schema.optionalKey(Schema.Any),
      }),
      Schema.Struct({
        error: Schema.Struct({
          message: Schema.String,
          name: Schema.String,
          stack: Schema.optionalKey(Schema.String),
        }),
        success: Schema.Literal(false),
      }),
    ])
  )
);

const decodeLogLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.String)
);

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

const maximumDepth = 1000;

const isTooDeep = (value: ExecutionResult["value"], depth = 0): boolean =>
  value instanceof Object &&
  (depth === maximumDepth ||
    Object.values(value).some((item) => isTooDeep(item, depth + 1)));

const readOutcome = (
  { error, value }: CodeEvaluationResult,
  stderr: string
) => {
  if (!error) {
    const outcome = decodeOutcome(value);

    if (outcome.success && isTooDeep(outcome.value)) {
      throw new RangeError(
        `Return value is nested too deeply (limit: ${maximumDepth} levels)`
      );
    }

    return outcome;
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

const maximumOutputBytes = 1024 * 1024;

const createOutput = () => {
  const chunks: Uint8Array[] = [];
  let size = 0;

  return {
    add: (chunk: Uint8Array) => {
      const kept = chunk.slice(0, maximumOutputBytes - size);

      if (kept.length > 0) {
        chunks.push(kept);

        size += kept.length;
      }
    },
    read: () => Buffer.concat(chunks).toString(),
  };
};

const readLogs = (stdout: string) =>
  stdout
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => Option.getOrElse(decodeLogLine(line), () => line));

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
    const stdout = createOutput();
    const stderr = createOutput();

    try {
      const result = await vm.javascript.evaluate(guestProgram, {
        inputs: { code, names },
        onStderr: stderr.add,
        onStdout: stdout.add,
        output: { capture: "none" },
        timeoutMs: timeout,
        ...(signal && { signal }),
      });

      return {
        ...readOutcome(result, stderr.read()),
        logs: readLogs(stdout.read()),
      };
    } catch (error) {
      const { message, name } =
        error instanceof Error ? error : new Error(String(error));

      return {
        error: { message, name },
        logs: readLogs(stdout.read()),
        success: false as const,
      };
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
