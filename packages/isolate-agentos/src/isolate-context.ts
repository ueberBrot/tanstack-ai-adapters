import type { AgentOs, CodeEvaluationResult } from "@rivet-dev/agentos";
import type {
  ExecutionResult,
  IsolateContext,
  NormalizedError,
} from "@tanstack/ai-code-mode";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import { guestProgram } from "./guest-program.ts";

class EvaluationError extends Data.TaggedError("EvaluationError")<{
  readonly cause: unknown;
}> {}

const Outcome = Schema.fromJsonString(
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
);

const decodeOutcome = Schema.decodeUnknownEffect(Outcome);

const decodeLogLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.String)
);

const timeoutError: NormalizedError = {
  message: "Execution timed out",
  name: "TimeoutError",
};

const limitErrors = new Map<string, NormalizedError>([
  ["execution_timed_out", timeoutError],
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

const failed = (error: NormalizedError) => ({ error, success: false as const });

const normalize = (cause: unknown) => {
  const { message, name } =
    cause instanceof Error ? cause : new Error(String(cause));

  return { message, name } satisfies NormalizedError;
};

const readOutcome = (
  { error, value }: CodeEvaluationResult,
  stderr: string
) => {
  if (!error) {
    return decodeOutcome(value).pipe(
      Effect.filterOrFail(
        (outcome) => !(outcome.success && isTooDeep(outcome.value)),
        () =>
          new RangeError(
            `Return value is nested too deeply (limit: ${maximumDepth} levels)`
          )
      ),
      Effect.mapError((cause) => new EvaluationError({ cause }))
    );
  }

  const message = stderr.trim();

  return Effect.succeed(
    failed(
      limitErrors.get(error.code) ?? {
        message: message === "" ? error.message : message,
        name: error.name,
      }
    )
  );
};

const settle = async (evaluation: Promise<CodeEvaluationResult>) => {
  try {
    return Exit.succeed(await evaluation);
  } catch (error) {
    return Exit.fail(new EvaluationError({ cause: error }));
  }
};

const evaluateUntilStopped = (
  start: (signal: AbortSignal) => Promise<CodeEvaluationResult>
) =>
  Effect.callback<CodeEvaluationResult, EvaluationError>((resume, signal) => {
    const settled = settle(start(signal));

    void settled.then(resume);

    return Effect.promise(async () => await settled);
  });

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
 * Starts an agentOS VM and runs programs in it. The VM lives in a scope that
 * `dispose` closes: first the released effect completes, which answers every
 * waiting tool call, then the VM is disposed.
 *
 * @param options - The VM factory, the tool names, the runtime, and the limits of a program.
 * @returns A context that owns the VM.
 */
export const makeAgentOsIsolateContext = Effect.fnUntraced(
  function* makeAgentOsIsolateContext({
    createVm,
    names,
    runtime,
    timeout,
  }: {
    createVm: (released: Effect.Effect<NormalizedError>) => Promise<AgentOs>;
    names: string[];
    runtime: ManagedRuntime.ManagedRuntime<never, never>;
    timeout: number;
  }) {
    const scope = yield* Scope.make();
    const disposal = yield* Deferred.make<NormalizedError>();

    const vm = yield* Effect.acquireRelease(
      Effect.promise(async () => await createVm(Deferred.await(disposal))),
      (created) =>
        Effect.promise(async () => {
          await created.dispose();
        })
    ).pipe(Scope.provide(scope));

    yield* Scope.addFinalizer(scope, Deferred.succeed(disposal, disposedError));

    const dispose = yield* Effect.cached(Scope.close(scope, Exit.void));

    const execute = Effect.fnUntraced(function* execute(
      code: string,
      signal: AbortSignal | undefined
    ) {
      const stdout = createOutput();
      const stderr = createOutput();

      const outcome = yield* evaluateUntilStopped(
        async (interruption) =>
          await vm.javascript.evaluate(guestProgram, {
            inputs: { code, names },
            onStderr: stderr.add,
            onStdout: stdout.add,
            output: { capture: "none" },
            signal: signal
              ? AbortSignal.any([signal, interruption])
              : interruption,
          })
      ).pipe(
        Effect.timeout(timeout),
        Effect.flatMap((result) => readOutcome(result, stderr.read())),
        Effect.catchTag("TimeoutError", () =>
          Effect.succeed(failed(timeoutError))
        ),
        Effect.catchTag("EvaluationError", ({ cause }) =>
          Effect.succeed(failed(normalize(cause)))
        )
      );

      const result = { ...outcome, logs: readLogs(stdout.read()) };

      if (result.success) {
        return result;
      }

      if (signal?.aborted === true) {
        return { ...result, error: abortError(signal) };
      }

      return (yield* Deferred.isDone(disposal))
        ? { ...result, error: disposedError }
        : result;
    });

    const context: IsolateContext = {
      dispose: async () => {
        await runtime.runPromise(dispose);
      },
      execute: async (code, { signal }: { signal?: AbortSignal } = {}) =>
        await runtime.runPromise(execute(code, signal)),
    };

    return context;
  }
);
