import { defineChatMiddleware } from "@tanstack/ai";
import {
  DEFAULT_WORKSPACE_ROOT,
  provideToolBridgeProvisioner,
  resolveApproval,
  SandboxCapability,
  ToolBridgeProvisionerCapability,
} from "@tanstack/ai-sandbox";
import type {
  SandboxCreateInput,
  SandboxHandle,
  SandboxPolicy,
  SandboxProvider,
} from "@tanstack/ai-sandbox";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import { SharedProxy } from "./net/sharedProxy.ts";
import { pinnedBaseFolder } from "./sandbox/baseFolder.ts";
import type { BaseFolder } from "./sandbox/baseFolder.ts";
import { acceptBridges, runBridgeProvisioner } from "./sandbox/bridges.ts";
import { capabilitiesOf, makeHandle, providerName } from "./sandbox/handle.ts";
import { oneAtATime } from "./sandbox/locks.ts";
import { decodeOptions } from "./sandbox/options.ts";
import type { SeatbeltConfig } from "./sandbox/options.ts";
import { startRuntime } from "./sandbox/runtime.ts";
import {
  isResumable,
  makeSandbox,
  removeSandbox,
  resumeSandbox,
} from "./sandbox/sandbox.ts";
import type { Sandbox } from "./sandbox/sandbox.ts";
import { unsupportedPlatform } from "./seatbelt/availability.ts";
import type { SeatbeltSandboxOptions } from "./seatbelt/SeatbeltOptions.ts";

export { NativeSandboxUnavailableError } from "./sandbox/UnavailableError.ts";

export type { SeatbeltSandboxOptions } from "./seatbelt/SeatbeltOptions.ts";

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

const createSandbox = Effect.fnUntraced(function* createWithSharedProxy(
  config: SeatbeltConfig,
  base: BaseFolder,
  input: SandboxCreateInput
) {
  const proxy = yield* SharedProxy;

  return yield* makeSandbox(config, proxy, {
    _tag: "New",
    access: {
      network: !isDenied(input.policy, "network"),
      workspaceRoot: input.workspace?.root ?? DEFAULT_WORKSPACE_ROOT,
      writeWorkspace: !isDenied(input.policy, "fileWrite"),
    },
    base,
  });
});

const reopenSandbox = Effect.fnUntraced(function* reopenWithSharedProxy(
  config: SeatbeltConfig,
  base: BaseFolder,
  id: string
) {
  const proxy = yield* SharedProxy;

  return yield* resumeSandbox(config, base, proxy, id);
});

interface Live {
  readonly closed: boolean;
  readonly handle: SandboxHandle;
  readonly name: string | undefined;
  readonly sandbox: Sandbox;
}

/**
 * Creates a `@tanstack/ai-sandbox` provider that runs every command under a
 * macOS Seatbelt profile. Commands can write only to the workspace and their
 * own temp folder, cannot read the denied secret files, and reach the network
 * only through a proxy in this process that forwards requests to the allowed
 * hosts. All sandboxes of one provider share that proxy, and each sandbox has
 * its own channel into it, so each keeps its own allow-list. With
 * `network.allowLocalBinding`, commands also connect straight to every port
 * of the Mac, the other channels included, and may listen on every interface.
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
  const config = Result.getOrThrow(decodeOptions(options));
  const unavailable = unsupportedPlatform(process.platform);

  if (unavailable !== undefined) {
    throw unavailable;
  }

  const base = pinnedBaseFolder(config);

  const { run, runtime } = startRuntime();
  const live = new Map<string, Live>();
  const named = new Map<string, string>();

  const closeThenRemove = (id: string) =>
    Effect.uninterruptible(
      Effect.gen(function* closeThenRemoveFolders() {
        const entry = live.get(id);

        if (entry !== undefined) {
          live.set(id, { ...entry, closed: true });

          yield* entry.sandbox.close;
        }

        yield* removeSandbox(
          config,
          base,
          Option.map(
            Option.fromUndefinedOr(entry),
            ({ sandbox }) => sandbox.record
          ),
          id
        );

        live.delete(id);

        if (entry?.name !== undefined && named.get(entry.name) === id) {
          named.delete(entry.name);
        }
      })
    );

  const destroyRoot = (id: string) => oneAtATime(id, closeThenRemove(id));

  const destroyOwn = (sandbox: Sandbox) => {
    let earlier: Exit.Exit<
      void,
      Effect.Error<ReturnType<typeof closeThenRemove>>
    > = Exit.void;

    const remember = (exit: typeof earlier) =>
      Effect.sync(() => {
        earlier = exit;
      });

    return oneAtATime(
      sandbox.root,
      Effect.suspend(() => {
        const held = live.get(sandbox.root)?.sandbox;

        if (held === sandbox) {
          return Effect.onExit(closeThenRemove(sandbox.root), remember);
        }

        return held === undefined ? Effect.void : earlier;
      })
    );
  };

  const adopt = (
    sandbox: Sandbox,
    env: Readonly<Record<string, string>>,
    name: string | undefined
  ) =>
    Effect.sync(() => {
      const destroy = destroyOwn(sandbox);

      const handle = makeHandle({
        createEnv: env,
        destroy: async () => {
          await run(destroy);
        },
        isLive: () => {
          const entry = live.get(sandbox.root);

          return entry?.sandbox === sandbox && !entry.closed;
        },
        config,
        runtime,
        sandbox,
      });

      acceptBridges(handle, sandbox.bridgePorts);

      live.set(sandbox.root, { closed: false, handle, name, sandbox });

      if (name !== undefined) {
        named.set(name, sandbox.root);
      }

      return handle;
    });

  const createNew = (input: SandboxCreateInput, name: string | undefined) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.flatMap(restore(createSandbox(config, base, input)), (sandbox) =>
        adopt(sandbox, input.env ?? {}, name)
      )
    );

  const replace = (name: string, input: SandboxCreateInput) =>
    oneAtATime(
      `name ${name}`,
      Effect.gen(function* destroyThenCreate() {
        const previous = named.get(name);

        if (previous !== undefined) {
          yield* destroyRoot(previous);

          named.delete(name);
        }

        return yield* createNew(input, name);
      })
    );

  const reopen = (id: string) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.flatMap(
        restore(reopenSandbox(config, base, id)),
        Option.match({
          onNone: () => Effect.succeed(null),
          onSome: (sandbox) => adopt(sandbox, {}, undefined),
        })
      )
    );

  const resumeRoot = (id: string) =>
    oneAtATime(
      id,
      Effect.gen(function* reopenOrCheckHeld() {
        const entry = live.get(id);

        if (entry === undefined || entry.closed) {
          return yield* reopen(id);
        }

        return (yield* isResumable(config, base, id)) ? entry.handle : null;
      })
    );

  return {
    capabilities: () => capabilitiesOf(config),
    create: async (input) =>
      await run(
        input.id === undefined
          ? createNew(input, undefined)
          : replace(input.id, input),
        input.signal
      ),
    destroy: async ({ id, signal }) => {
      await run(destroyRoot(id), signal);
    },
    name: providerName,
    resume: async ({ id, signal }) => await run(resumeRoot(id), signal),
  } satisfies SandboxProvider;
};

/**
 * Chat middleware that lets the sandbox of a run reach the run's host tool
 * bridge. Harness adapters such as Claude Code and Codex serve TanStack tools
 * to the agent through a bridge on `127.0.0.1`, which a Seatbelt sandbox
 * cannot reach on its own. With this middleware, the sandbox's proxy forwards
 * requests to the bridge that a run provisions, for the sandbox that
 * `withSandbox()` gives that run, on the bridge's port alone and until the
 * bridge closes. Other sandboxes and other loopback ports stay closed, unless
 * `network.allowLocalBinding` lets commands connect to every port directly.
 * Add it after `withSandbox()`.
 */
export const withSeatbeltBridge = defineChatMiddleware({
  name: "seatbelt-bridge",
  provides: [ToolBridgeProvisionerCapability],
  requires: [SandboxCapability],
  setup: (run) => {
    provideToolBridgeProvisioner(run, runBridgeProvisioner(run));
  },
});
