import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as NodePath from "@effect/platform-node-shared/NodePath";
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
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as UserDirectories from "effect/persistence/UserDirectories";
import * as Predicate from "effect/Predicate";
import type * as ChildProcess from "effect/process/ChildProcess";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import type { SeatbeltConfig } from "../options.ts";
import { makeSharedProxy } from "../proxy.ts";
import type { SharedProxy } from "../proxy.ts";
import { collectText, exitCodeOf, signalWithNumber } from "./exit-status.ts";
import { makeSandboxFs } from "./files.ts";
import type { Sandbox } from "./sandbox.ts";

export const providerName = "seatbelt";

export class ProxyService extends Context.Service<ProxyService, SharedProxy>()(
  "@ueberbrot/tanstack-ai-sandbox-native/ProxyService"
) {}

const platform = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);

const services = Layer.mergeAll(
  platform,
  UserDirectories.layer,
  NodeChildProcessSpawner.layer.pipe(Layer.provide(platform)),
  Layer.effect(ProxyService, makeSharedProxy())
);

type Services = Layer.Success<typeof services>;

type Runtime = ManagedRuntime.ManagedRuntime<Services, never>;

const runWith =
  (runtime: Runtime) =>
  async <A, E>(effect: Effect.Effect<A, E, Services>, signal?: AbortSignal) => {
    signal?.throwIfAborted();

    try {
      return await runtime.runPromise(
        effect,
        signal === undefined ? undefined : { signal }
      );
    } catch (error) {
      throw signal?.aborted === true ? signal.reason : error;
    }
  };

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

interface HandleInput {
  readonly config: SeatbeltConfig;
  readonly createEnv: Readonly<Record<string, string>>;
  readonly id: string;
  readonly onDestroyed: () => void;
  readonly runtime: Runtime;
  readonly sandbox: Sandbox;
}

export const makeHandle = ({
  config,
  createEnv,
  id,
  onDestroyed,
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
      destroying ??= run(sandbox.destroy).finally(onDestroyed);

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

export const startRuntime = () => {
  const runtime: Runtime = ManagedRuntime.make(services);

  return { run: runWith(runtime), runtime };
};
