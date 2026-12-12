import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as NodePath from "@effect/platform-node-shared/NodePath";
import { defineChatMiddleware } from "@tanstack/ai";
import {
  createExecBackedGit,
  DEFAULT_WORKSPACE_ROOT,
  provideToolBridgeProvisioner,
  resolveApproval,
  SandboxCapability,
  ToolBridgeProvisionerCapability,
  UnsupportedCapabilityError,
} from "@tanstack/ai-sandbox";
import type {
  ProcessOptions,
  SandboxCapabilities,
  SandboxCreateInput,
  SandboxFs,
  SandboxHandle,
  SandboxPolicy,
  SandboxProcess,
  SandboxProvider,
  SpawnHandle,
} from "@tanstack/ai-sandbox";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as UserDirectories from "effect/persistence/UserDirectories";
import * as Predicate from "effect/Predicate";
import type * as ChildProcess from "effect/process/ChildProcess";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import { unsupportedPlatform } from "./availability.ts";
import { decodeOptions } from "./options.ts";
import type { SeatbeltConfig } from "./options.ts";
import { makeSharedProxy } from "./proxy.ts";
import type { SharedProxy } from "./proxy.ts";
import { acceptBridges, runBridgeProvisioner } from "./sandbox/bridges.ts";
import {
  collectText,
  exitCodeOf,
  signalWithNumber,
} from "./sandbox/exit-status.ts";
import { makeSandboxFs } from "./sandbox/files.ts";
import {
  makeSandbox,
  removeSandbox,
  resumeSandbox,
} from "./sandbox/sandbox.ts";
import type { Sandbox } from "./sandbox/sandbox.ts";
import type { SeatbeltSandboxOptions } from "./seatbelt-options.ts";

export { NativeSandboxUnavailableError } from "./unavailable-error.ts";

export type { SeatbeltSandboxOptions } from "./seatbelt-options.ts";

const providerName = "seatbelt";

class ProxyService extends Context.Service<ProxyService, SharedProxy>()(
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

const capabilitiesOf = (config: SeatbeltConfig) =>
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

const makeHandle = ({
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

  const fs = makeSandboxFs(sandbox.paths, async (effect, signal) => {
    ensureLive();

    return await run(effect, signal);
  });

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

const isDenied = (
  policy: SandboxPolicy | undefined,
  capability: "fileWrite" | "network"
) => {
  const { decision, needsApproval } = resolveApproval({
    approvals: new Map(),
    id: `${providerName}:${capability}`,
    policy,
    capability,
  });

  return decision === "deny" && !needsApproval;
};

const createSandbox = (config: SeatbeltConfig, input: SandboxCreateInput) =>
  Effect.gen(function* createWithSharedProxy() {
    const proxy = yield* ProxyService;

    return yield* makeSandbox(config, proxy, {
      _tag: "New",
      access: {
        network: !isDenied(input.policy, "network"),
        workspaceRoot: input.workspace?.root ?? DEFAULT_WORKSPACE_ROOT,
        writeWorkspace: !isDenied(input.policy, "fileWrite"),
      },
    });
  });

const reopenSandbox = (config: SeatbeltConfig, id: string) =>
  Effect.gen(function* reopenWithSharedProxy() {
    const proxy = yield* ProxyService;

    return Option.getOrUndefined(yield* resumeSandbox(config, proxy, id));
  });

/**
 * Creates a `@tanstack/ai-sandbox` provider that runs every command under a
 * macOS Seatbelt profile. Commands can write only to the workspace and their
 * own temp folder, cannot read the denied secret files, and reach the network
 * only through a proxy in this process that forwards requests to the allowed
 * hosts. All sandboxes of one provider share that proxy, and each sandbox has
 * its own channel into it, so each keeps its own allow-list.
 *
 * @param options - The workspace, the network allow-list, the environment
 * and the secrets.
 * @returns The provider.
 * @throws {@link NativeSandboxUnavailableError} On an operating system other
 * than macOS. `create()` rejects with it when `/usr/bin/sandbox-exec` is
 * missing.
 * @throws {@link TypeError} When an option is invalid.
 */
export const seatbeltSandbox: (
  options?: SeatbeltSandboxOptions
) => SandboxProvider = (options = {}) => {
  const unavailable = unsupportedPlatform(process.platform);

  if (unavailable !== undefined) {
    throw unavailable;
  }

  const config = Result.getOrThrow(decodeOptions(options));

  const runtime: Runtime = ManagedRuntime.make(services);
  const run = runWith(runtime);
  const handles = new Map<string, Promise<SandboxHandle | undefined>>();

  const track = (
    sandbox: Sandbox,
    createEnv: Readonly<Record<string, string>>
  ) => {
    const handle = makeHandle({
      id: sandbox.root,
      onDestroyed: () => {
        handles.delete(sandbox.root);
      },
      config,
      createEnv,
      runtime,
      sandbox,
    });

    acceptBridges(handle, sandbox.bridgePorts);

    return handle;
  };

  const settle = async (
    id: string,
    opening: Promise<SandboxHandle | undefined>
  ) => {
    handles.set(id, opening);

    try {
      const handle = await opening;

      if (handle === undefined) {
        handles.delete(id);
      }

      return handle;
    } catch (error) {
      handles.delete(id);

      throw error;
    }
  };

  const create = async (input: SandboxCreateInput) => {
    const sandbox = await run(createSandbox(config, input), input.signal);

    const handle = track(sandbox, input.env ?? {});

    handles.set(handle.id, Promise.resolve(handle));

    return handle;
  };

  return {
    capabilities: () => capabilitiesOf(config),
    destroy: async ({ id, signal }) => {
      const known = handles.get(id);

      if (known === undefined) {
        await run(removeSandbox(config, id), signal);

        return;
      }

      const handle = await known;

      await handle?.destroy();
    },
    name: providerName,
    resume: async ({ id, signal }) => {
      const known = handles.get(id);

      if (known !== undefined) {
        return (await known) ?? null;
      }

      const opening = run(reopenSandbox(config, id), signal).then((sandbox) =>
        sandbox === undefined ? undefined : track(sandbox, {})
      );

      return (await settle(id, opening)) ?? null;
    },
    create,
  } satisfies SandboxProvider;
};

/**
 * Chat middleware that lets the sandbox of a run reach the run's host tool
 * bridge. Harness adapters such as Claude Code and Codex serve TanStack tools
 * to the agent through a bridge on `127.0.0.1`, which a Seatbelt sandbox
 * cannot reach on its own. With this middleware, the bridge that a run
 * provisions opens for the sandbox that `withSandbox()` gives that run, on
 * the bridge's port alone and until the bridge closes. Other sandboxes and
 * other loopback ports stay closed. Add it after `withSandbox()`.
 */
export const withSeatbeltBridge = defineChatMiddleware({
  name: "seatbelt-bridge",
  provides: [ToolBridgeProvisionerCapability],
  requires: [SandboxCapability],
  setup: (run) => {
    provideToolBridgeProvisioner(run, runBridgeProvisioner(run));
  },
});
