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
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import {
  collectText,
  exitCodeOf,
  signalNumberOf,
} from "../platform/exitStatus.ts";
import type { SandboxConfig } from "../platform/options.ts";
import { createSandboxFs, requireExisting } from "../workspace/files.ts";
import type { OnChange } from "../workspace/watch.ts";
import type { forkSandbox, snapshotSandbox } from "./copies.ts";
import { runWith } from "./runtime.ts";
import type { Runtime, Services } from "./runtime.ts";
import type { Sandbox } from "./sandbox.ts";

const toSignal = (
  provider: string,
  signal: NodeJS.Signals | number = "SIGTERM"
) =>
  Option.getOrThrowWith(
    signalNumberOf(signal),
    () =>
      new TypeError(
        `${provider}: kill() knows no signal with the ${Predicate.isNumber(signal) ? "number" : "name"} ${signal} on ${process.platform}. Pass a signal name such as "SIGTERM"`
      )
  );

export const capabilitiesOf = (config: SandboxConfig) =>
  ({
    backgroundProcesses: true,
    durableFilesystem: !config.removeOnDestroy,
    env: true,
    exec: true,
    fork: config.fork,
    fs: true,
    killableProcesses: true,
    networkPolicy: true,
    ports: config.publishPorts.length > 0,
    snapshots: config.snapshots,
    writableStdin: true,
  }) satisfies SandboxCapabilities;

class SandboxDestroyed extends Data.TaggedError("SandboxDestroyed")<{
  readonly id: string;
  readonly provider: string;
}> {
  override get message() {
    return `${this.provider}: sandbox ${this.id} was destroyed`;
  }
}

const resultOf = ({
  ended,
  handle,
  stop,
}: Effect.Success<ReturnType<Sandbox["start"]>>) =>
  Effect.all(
    {
      exitCode: handle.exitStatus.pipe(Effect.map(exitCodeOf)),
      stderr: collectText(handle.stderr),
      stdout: collectText(handle.stdout),
    },
    { concurrency: "unbounded" }
  ).pipe(
    Effect.tap(ended),
    Effect.onInterrupt(() => stop)
  );

const awaitOrInterrupt = <A, E>(fiber: Fiber.Fiber<A, E>) =>
  Fiber.await(fiber).pipe(Effect.onInterrupt(() => Fiber.interrupt(fiber)));

const untilClosed = <A, E, R, Closed>(
  scope: Scope.Scope,
  effect: Effect.Effect<A, E, R>,
  closed: Effect.Effect<never, Closed>
) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.forkIn(effect, scope).pipe(
      Effect.flatMap((fiber) => restore(awaitOrInterrupt(fiber))),
      Effect.filterOrElse(
        (exit) => !Exit.hasInterrupts(exit),
        () => closed
      ),
      Effect.flatten
    )
  );

export interface HandleInput {
  readonly config: SandboxConfig;
  readonly createEnv: Readonly<Record<string, string>>;
  readonly destroy: () => Promise<void>;
  readonly fork: Effect.Effect<
    SandboxHandle,
    Effect.Error<ReturnType<typeof forkSandbox>>,
    Services
  >;
  readonly snapshot: Effect.Effect<
    string,
    Effect.Error<ReturnType<typeof snapshotSandbox>>,
    Services
  >;
  readonly isLive: () => boolean;
  readonly provider: string;
  readonly runtime: Runtime;
  readonly sandbox: Sandbox;
}

export const createHandle = ({
  config,
  createEnv,
  destroy,
  fork,
  isLive,
  provider,
  runtime,
  sandbox,
  snapshot,
}: HandleInput) => {
  const run = runWith(runtime);
  const id = sandbox.root;
  const sandboxEnv = Ref.makeUnsafe(createEnv);

  const destroyed = Effect.suspend(() =>
    Effect.fail(new SandboxDestroyed({ id, provider }))
  );

  const ensureLive = Effect.suspend(() => (isLive() ? Effect.void : destroyed));

  const start = Effect.fnUntraced(function* startWhileLive(
    command: string,
    options: ProcessOptions | undefined,
    input?: Queue.Queue<string, Cause.Done>
  ) {
    yield* ensureLive;

    return yield* sandbox.start(command, {
      cwd: options?.cwd,
      env: options?.env,
      given: yield* Ref.get(sandboxEnv),
      input,
    });
  });

  const exec: SandboxProcess["exec"] = async (command, options) =>
    await run(
      start(command, options).pipe(Effect.flatMap(resultOf)),
      options?.signal
    );

  const spawn: SandboxProcess["spawn"] = async (command, options) => {
    const abort = options?.signal;

    const { ended, handle, input, kill, stop } = await run(
      Effect.gen(function* spawnCommand() {
        const queue = yield* Queue.unbounded<string, Cause.Done>();

        const started = yield* start(command, options, queue);

        return { ...started, input: queue };
      }),
      abort
    );

    runtime.runFork(handle.exitStatus.pipe(Effect.onInterrupt(() => stop)), {
      signal: abort,
    });

    return {
      kill: async (signal) => {
        runtime.runFork(kill(toSignal(provider, signal)));

        await Promise.resolve();
      },
      pid: handle.pid,
      stderr: Stream.toAsyncIterable(Stream.decodeText(handle.stderr)),
      stdin: {
        end: async () => {
          await run(Queue.end(input));
        },
        write: async (data) => {
          await run(Queue.offer(input, data));
        },
      },
      stdout: Stream.toAsyncIterable(Stream.decodeText(handle.stdout)),
      wait: async () =>
        await run(
          handle.exitStatus.pipe(Effect.map(exitCodeOf), Effect.tap(ended))
        ),
    } satisfies SpawnHandle;
  };

  const copyWhileLive = async <A, E>(
    capability: "fork" | "snapshots",
    copying: Effect.Effect<A, E, Services>,
    signal: AbortSignal | undefined
  ) => {
    if (!config[capability]) {
      throw new UnsupportedCapabilityError(
        provider,
        capability,
        `Set ${capability}: true in the options of ${provider}Sandbox().`
      );
    }

    return await run(
      Effect.andThen(
        ensureLive,
        untilClosed(sandbox.copies, copying, destroyed)
      ),
      signal
    );
  };

  const process = { exec, spawn } satisfies SandboxProcess;

  const fs = createSandboxFs(
    sandbox.paths,
    sandbox.file,
    sandbox.fileTools,
    async (effect, signal) =>
      await run(Effect.andThen(ensureLive, effect), signal)
  );

  const watch: NonNullable<SandboxFs["watch"]> = async (path, onEvent) => {
    const base = path.replace(/\/$/u, "");

    const notify: (
      event: Parameters<typeof onEvent>[0]
    ) => Promise<void> | void = onEvent;

    const report: OnChange = async (event) => {
      await notify({
        path: `${base}/${event.path}`,
        type: Predicate.isTagged(event, "Update") ? "change" : "rename",
      });
    };

    const { stop } = await run(
      ensureLive.pipe(
        Effect.andThen(sandbox.paths.follow(path)),
        Effect.flatMap(requireExisting(sandbox.file.read, path)),
        Effect.flatMap((folder) => sandbox.watch(folder, report))
      )
    );

    return {
      stop: async () => {
        await run(stop);
      },
    };
  };

  return {
    capabilities: {
      ...capabilitiesOf(config),
      durableFilesystem: !sandbox.record.removeOnDestroy,
    },
    env: {
      set: async (vars) => {
        await run(Ref.update(sandboxEnv, (env) => ({ ...env, ...vars })));
      },
    },
    fork: async (options) => await copyWhileLive("fork", fork, options?.signal),
    fs: { ...fs, watch },
    git: createExecBackedGit(process, sandbox.workspace),
    ports: {
      connect: async (port, options) => {
        if (config.publishPorts.length === 0) {
          throw new UnsupportedCapabilityError(provider, "ports");
        }

        const hostPort = await run(
          ensureLive.pipe(Effect.flatMap(() => sandbox.hostPortOf(port))),
          options?.signal
        );

        return { url: `http://127.0.0.1:${hostPort}` };
      },
    },
    snapshot: async (label, options) => {
      const root = await copyWhileLive("snapshots", snapshot, options?.signal);

      return label === undefined ? { id: root } : { id: root, label };
    },
    workspaceRoot: sandbox.workspace,
    destroy,
    id,
    process,
    provider,
  } satisfies SandboxHandle;
};
