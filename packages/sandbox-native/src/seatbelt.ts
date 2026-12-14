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
import { constUndefined } from "effect/Function";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import { unsupportedPlatform } from "./availability.ts";
import { decodeOptions } from "./options.ts";
import type { SeatbeltConfig } from "./options.ts";
import { pinnedBaseFolder } from "./sandbox/base-folder.ts";
import type { BaseFolder } from "./sandbox/base-folder.ts";
import { acceptBridges, runBridgeProvisioner } from "./sandbox/bridges.ts";
import { capabilitiesOf, makeHandle, providerName } from "./sandbox/handle.ts";
import { ProxyService, startRuntime } from "./sandbox/runtime.ts";
import {
  makeSandbox,
  removeSandbox,
  resumeSandbox,
} from "./sandbox/sandbox.ts";
import type { Sandbox } from "./sandbox/sandbox.ts";
import type { SeatbeltSandboxOptions } from "./seatbelt-options.ts";

export { NativeSandboxUnavailableError } from "./unavailable-error.ts";

export type { SeatbeltSandboxOptions } from "./seatbelt-options.ts";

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

const createSandbox = (
  config: SeatbeltConfig,
  base: BaseFolder,
  input: SandboxCreateInput
) =>
  Effect.gen(function* createWithSharedProxy() {
    const proxy = yield* ProxyService;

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

const reopenSandbox = (config: SeatbeltConfig, base: BaseFolder, id: string) =>
  Effect.gen(function* reopenWithSharedProxy() {
    const proxy = yield* ProxyService;

    return Option.getOrUndefined(yield* resumeSandbox(config, base, proxy, id));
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
  const base = pinnedBaseFolder(config);

  const { run, runtime } = startRuntime();
  const handles = new Map<string, Promise<SandboxHandle | undefined>>();

  const track = (
    sandbox: Sandbox,
    createEnv: Readonly<Record<string, string>>,
    onDestroyed?: () => void
  ) => {
    const handle = makeHandle({
      id: sandbox.root,
      onDestroy: (destroying) => {
        const closing = Promise.allSettled([destroying]).then(constUndefined);

        handles.set(sandbox.root, closing);

        void closing.finally(() => {
          if (handles.get(sandbox.root) === closing) {
            handles.delete(sandbox.root);
          }

          onDestroyed?.();
        });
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

  const named = new Map<string, Promise<SandboxHandle>>();

  const createNew = async (
    input: SandboxCreateInput,
    onDestroyed?: () => void
  ) => {
    const sandbox = await run(createSandbox(config, base, input), input.signal);

    const handle = track(sandbox, input.env ?? {}, onDestroyed);

    handles.set(handle.id, Promise.resolve(handle));

    return handle;
  };

  const replace = async (
    previous: Promise<SandboxHandle> | undefined,
    input: SandboxCreateInput,
    forget: () => void
  ) => {
    const [stale] = await Promise.allSettled([previous]);

    input.signal?.throwIfAborted();

    if (stale?.status === "fulfilled") {
      await stale.value?.destroy();
    }

    return await createNew(input, forget);
  };

  const create = async (input: SandboxCreateInput) => {
    const { id: name, signal } = input;

    signal?.throwIfAborted();

    if (name === undefined) {
      return await createNew(input);
    }

    const forget = () => {
      if (named.get(name) === creating) {
        named.delete(name);
      }
    };

    const previous = named.get(name);
    const creating = replace(previous, input, forget);

    named.set(name, creating);

    try {
      return await creating;
    } catch (error) {
      if (named.get(name) === creating && previous !== undefined) {
        named.set(name, previous);
      }

      forget();

      throw error;
    }
  };

  const resume: SandboxProvider["resume"] = async (input) => {
    const { id, signal } = input;

    signal?.throwIfAborted();

    const known = handles.get(id);

    if (known !== undefined) {
      const handle = await known;

      signal?.throwIfAborted();

      return handle ?? (handles.get(id) === known ? null : await resume(input));
    }

    const opening = run(reopenSandbox(config, base, id), signal).then(
      (sandbox) => (sandbox === undefined ? undefined : track(sandbox, {}))
    );

    return (await settle(id, opening)) ?? null;
  };

  return {
    capabilities: () => capabilitiesOf(config),
    destroy: async ({ id, signal }) => {
      signal?.throwIfAborted();

      const known = handles.get(id);

      if (known === undefined) {
        await run(removeSandbox(config, base, id), signal);

        return;
      }

      const handle = await known;

      signal?.throwIfAborted();

      await handle?.destroy();
    },
    name: providerName,
    resume,
    create,
  } satisfies SandboxProvider;
};

/**
 * Chat middleware that lets the sandbox of a run reach the run's host tool
 * bridge. Harness adapters such as Claude Code and Codex serve TanStack tools
 * to the agent through a bridge on `127.0.0.1`, which a Seatbelt sandbox
 * cannot reach on its own. With this middleware, the sandbox's proxy forwards
 * requests to the bridge that a run provisions, for the sandbox that
 * `withSandbox()` gives that run, on the bridge's port alone and until the
 * bridge closes. Other sandboxes and other loopback ports stay closed. Add it
 * after `withSandbox()`.
 */
export const withSeatbeltBridge = defineChatMiddleware({
  name: "seatbelt-bridge",
  provides: [ToolBridgeProvisionerCapability],
  requires: [SandboxCapability],
  setup: (run) => {
    provideToolBridgeProvisioner(run, runBridgeProvisioner(run));
  },
});
