import { DEFAULT_WORKSPACE_ROOT, resolveApproval } from "@tanstack/ai-sandbox";
import type {
  SandboxCreateInput,
  SandboxHandle,
  SandboxPolicy,
  SandboxProvider,
} from "@tanstack/ai-sandbox";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

import { SharedProxy } from "../net/sharedProxy.ts";
import { pinnedBaseFolder } from "./baseFolder.ts";
import type { BaseFolder } from "./baseFolder.ts";
import { acceptBridges } from "./bridges.ts";
import { capabilitiesOf, makeHandle } from "./handle.ts";
import { oneAtATime } from "./locks.ts";
import type { SeatbeltConfig } from "./options.ts";
import { startRuntime } from "./runtime.ts";
import type { PlatformLayer } from "./runtime.ts";
import {
  isResumable,
  makeSandbox,
  removeSandbox,
  resumeSandbox,
} from "./sandbox.ts";
import type { Sandbox } from "./sandbox.ts";

const isDenied = (
  provider: string,
  policy: SandboxPolicy | undefined,
  capability: "fileWrite" | "network"
) => {
  const { decision, needsApproval } = resolveApproval({
    approvals: new Map(),
    id: `${provider}:${capability}`,
    policy,
    capability,
  });

  return decision === "deny" && !needsApproval;
};

const createSandbox = Effect.fnUntraced(function* createWithSharedProxy(
  provider: string,
  config: SeatbeltConfig,
  base: BaseFolder,
  input: SandboxCreateInput
) {
  const proxy = yield* SharedProxy;

  return yield* makeSandbox(config, proxy, {
    _tag: "New",
    access: {
      network: !isDenied(provider, input.policy, "network"),
      workspaceRoot: input.workspace?.root ?? DEFAULT_WORKSPACE_ROOT,
      writeWorkspace: !isDenied(provider, input.policy, "fileWrite"),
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

export const makeProvider = (
  provider: string,
  platform: PlatformLayer,
  config: SeatbeltConfig
) => {
  const base = pinnedBaseFolder(config);

  const { run, runtime } = startRuntime(platform);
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
        provider,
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
      Effect.flatMap(
        restore(createSandbox(provider, config, base, input)),
        (sandbox) => adopt(sandbox, input.env ?? {}, name)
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
    name: provider,
    resume: async ({ id, signal }) => await run(resumeRoot(id), signal),
  } satisfies SandboxProvider;
};
