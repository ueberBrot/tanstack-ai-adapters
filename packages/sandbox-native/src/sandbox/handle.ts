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
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import type * as ChildProcess from "effect/process/ChildProcess";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import {
  collectText,
  exitCodeOf,
  signalNumberOf,
} from "../platform/exitStatus.ts";
import type { SandboxConfig } from "../platform/options.ts";
import { createSandboxFs, requireExisting } from "../workspace/files.ts";
import type { OnChange } from "../workspace/watch.ts";
import { runWith } from "./runtime.ts";
import type { Runtime } from "./runtime.ts";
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
    fork: false,
    fs: true,
    killableProcesses: true,
    networkPolicy: true,
    ports: false,
    snapshots: false,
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
  stderr,
  stdout,
  stop,
}: Effect.Success<ReturnType<Sandbox["start"]>>) =>
  Effect.all(
    {
      exitCode: handle.exitStatus.pipe(Effect.map(exitCodeOf)),
      stderr: collectText(stderr),
      stdout: collectText(stdout),
    },
    { concurrency: "unbounded" }
  ).pipe(
    Effect.tap(ended),
    Effect.onInterrupt(() => stop)
  );

export interface HandleInput {
  readonly config: SandboxConfig;
  readonly createEnv: Readonly<Record<string, string>>;
  readonly destroy: () => Promise<void>;
  readonly isLive: () => boolean;
  readonly provider: string;
  readonly runtime: Runtime;
  readonly sandbox: Sandbox;
}

export const createHandle = ({
  config,
  createEnv,
  destroy,
  isLive,
  provider,
  runtime,
  sandbox,
}: HandleInput) => {
  const run = runWith(runtime);
  const id = sandbox.root;
  const sandboxEnv = Ref.makeUnsafe(createEnv);

  const ensureLive = Effect.suspend(() =>
    isLive() ? Effect.void : Effect.fail(new SandboxDestroyed({ id, provider }))
  );

  const start = Effect.fnUntraced(function* startWhileLive(
    command: string,
    options: ProcessOptions | undefined,
    stdin: ChildProcess.CommandInput
  ) {
    yield* ensureLive;

    return yield* sandbox.start(command, {
      cwd: options?.cwd,
      env: options?.env,
      given: yield* Ref.get(sandboxEnv),
      stdin,
    });
  });

  const exec: SandboxProcess["exec"] = async (command, options) =>
    await run(
      start(command, options, "ignore").pipe(Effect.flatMap(resultOf)),
      options?.signal
    );

  const spawn: SandboxProcess["spawn"] = async (command, options) => {
    const abort = options?.signal;

    const { ended, handle, input, kill, stderr, stdout, stop } = await run(
      Effect.gen(function* spawnCommand() {
        const queue = yield* Queue.unbounded<string, Cause.Done>();

        const started = yield* start(
          command,
          options,
          Stream.encodeText(Stream.fromQueue(queue))
        );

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
      stderr: Stream.toAsyncIterable(Stream.decodeText(stderr)),
      stdin: {
        end: async () => {
          await run(Queue.end(input));
        },
        write: async (data) => {
          await run(Queue.offer(input, data));
        },
      },
      stdout: Stream.toAsyncIterable(Stream.decodeText(stdout)),
      wait: async () =>
        await run(
          handle.exitStatus.pipe(Effect.map(exitCodeOf), Effect.tap(ended))
        ),
    } satisfies SpawnHandle;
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

    const report: OnChange = (event) => {
      onEvent({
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
    capabilities: capabilitiesOf(config),
    env: {
      set: async (vars) => {
        await run(Ref.update(sandboxEnv, (env) => ({ ...env, ...vars })));
      },
    },
    fs: { ...fs, watch },
    git: createExecBackedGit(process, sandbox.workspace),
    ports: {
      connect: async () => {
        await Promise.resolve();

        throw new UnsupportedCapabilityError(provider, "ports");
      },
    },
    workspaceRoot: sandbox.workspace,
    destroy,
    id,
    process,
    provider,
  } satisfies SandboxHandle;
};
