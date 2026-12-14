import {
  createExecBackedGit,
  UnsupportedCapabilityError,
} from "@tanstack/ai-sandbox";
import type {
  ProcessOptions,
  SandboxCapabilities,
  SandboxFs,
  SandboxHandle,
  SandboxProcess,
  SpawnHandle,
} from "@tanstack/ai-sandbox";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import type * as ChildProcess from "effect/process/ChildProcess";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import type { SeatbeltConfig } from "../options.ts";
import { collectText, exitCodeOf, signalWithNumber } from "./exit-status.ts";
import { makeSandboxFs, requireExisting } from "./files.ts";
import { runWith } from "./runtime.ts";
import type { Runtime } from "./runtime.ts";
import type { Sandbox } from "./sandbox.ts";

export const providerName = "seatbelt";

const isSignal = (name: string | undefined): name is ChildProcess.Signal =>
  name?.startsWith("SIG") === true;

const toSignal = (signal: NodeJS.Signals | number | undefined) => {
  const name = Predicate.isNumber(signal) ? signalWithNumber(signal) : signal;

  return isSignal(name) ? name : undefined;
};

const encoder = new TextEncoder();

export const capabilitiesOf = (config: SeatbeltConfig) =>
  ({
    backgroundProcesses: true,
    durableFilesystem: !config.removeOnDestroy,
    env: true,
    exec: true,
    fork: false,
    fs: true,
    killableProcesses: true,
    networkPolicy: true,
    ports: false,
    snapshots: false,
    writableStdin: true,
  }) satisfies SandboxCapabilities;

export interface HandleInput {
  readonly config: SeatbeltConfig;
  readonly createEnv: Readonly<Record<string, string>>;
  readonly id: string;
  readonly onDestroy: (destroying: Promise<void>) => void;
  readonly runtime: Runtime;
  readonly sandbox: Sandbox;
}

export const makeHandle = ({
  config,
  createEnv,
  id,
  onDestroy,
  runtime,
  sandbox,
}: HandleInput) => {
  const run = runWith(runtime);
  let sandboxEnv = createEnv;
  let destroying: Promise<void> | undefined;

  const ensureLive = () => {
    if (destroying !== undefined) {
      throw new Error(`seatbelt: sandbox ${id} was destroyed`);
    }
  };

  const settingsOf = (options: ProcessOptions | undefined) => ({
    cwd: options?.cwd,
    env: options?.env,
    given: sandboxEnv,
  });

  const exec: SandboxProcess["exec"] = async (command, options) => {
    ensureLive();

    return await run(
      Effect.gen(function* execCommand() {
        const { handle, stop } = yield* sandbox.start(command, {
          ...settingsOf(options),
          stdin: "ignore",
        });

        return yield* Effect.all(
          {
            exitCode: handle.exitStatus.pipe(Effect.map(exitCodeOf)),
            stderr: collectText(handle.stderr),
            stdout: collectText(handle.stdout),
          },
          { concurrency: "unbounded" }
        ).pipe(Effect.onInterrupt(() => stop));
      }),
      options?.signal
    );
  };

  const spawn: SandboxProcess["spawn"] = async (command, options) => {
    ensureLive();

    const abort = options?.signal;

    const input = await run(Queue.unbounded<Uint8Array, Cause.Done>(), abort);

    const { handle, stop } = await run(
      sandbox.start(command, {
        ...settingsOf(options),
        stdin: Stream.fromQueue(input),
      }),
      abort
    );

    const onAbort = () => {
      runtime.runFork(stop);
    };

    abort?.addEventListener("abort", onAbort, { once: true });

    runtime.runFork(
      handle.exitStatus.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            abort?.removeEventListener("abort", onAbort);
          })
        )
      )
    );

    if (abort?.aborted === true) {
      onAbort();
    }

    return {
      kill: async (signal) => {
        runtime.runFork(handle.kill({ killSignal: toSignal(signal) }));

        await Promise.resolve();
      },
      pid: handle.pid,
      stderr: Stream.toAsyncIterable(Stream.decodeText(handle.stderr)),
      stdin: {
        end: async () => {
          await run(Queue.end(input));
        },
        write: async (data) => {
          await run(Queue.offer(input, encoder.encode(data)));
        },
      },
      stdout: Stream.toAsyncIterable(Stream.decodeText(handle.stdout)),
      wait: async () =>
        await run(handle.exitStatus.pipe(Effect.map(exitCodeOf))),
    } satisfies SpawnHandle;
  };

  const process = { exec, spawn } satisfies SandboxProcess;

  const fs = makeSandboxFs(
    sandbox.paths,
    sandbox.file,
    async (effect, signal) => {
      ensureLive();

      return await run(effect, signal);
    }
  );

  const watch: NonNullable<SandboxFs["watch"]> = async (path, onEvent) => {
    ensureLive();

    const base = path.replace(/\/$/u, "");

    const { stop } = await run(
      sandbox.paths.follow(path).pipe(
        Effect.flatMap(requireExisting(sandbox.file, path)),
        Effect.flatMap((folder) =>
          sandbox.watch(folder, (event) => {
            onEvent({
              path: `${base}/${event.path}`,
              type: event._tag === "Update" ? "change" : "rename",
            });
          })
        )
      )
    );

    return {
      stop: async () => {
        await run(stop);
      },
    };
  };

  return {
    capabilities: capabilitiesOf(config),
    destroy: async () => {
      if (destroying === undefined) {
        destroying = run(sandbox.destroy);

        onDestroy(destroying);
      }

      await destroying;
    },
    env: {
      set: async (vars) => {
        sandboxEnv = { ...sandboxEnv, ...vars };

        await Promise.resolve();
      },
    },
    fs: { ...fs, watch },
    git: createExecBackedGit(process, sandbox.workspace),
    ports: {
      connect: async () => {
        await Promise.resolve();

        throw new UnsupportedCapabilityError(providerName, "ports");
      },
    },
    provider: providerName,
    workspaceRoot: sandbox.workspace,
    id,
    process,
  } satisfies SandboxHandle;
};
