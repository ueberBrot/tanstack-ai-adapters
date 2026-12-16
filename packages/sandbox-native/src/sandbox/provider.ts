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
import * as Ref from "effect/Ref";

import { SharedProxy } from "../net/sharedProxy.ts";
import type { SandboxConfig } from "../platform/options.ts";
import { pinnedBaseFolder } from "../workspace/baseFolder.ts";
import type { BaseFolder } from "../workspace/baseFolder.ts";
import { acceptBridges } from "./bridges.ts";
import { capabilitiesOf, makeHandle } from "./handle.ts";
import { oneAtATime } from "./locks.ts";
import { startRuntime } from "./runtime.ts";
import type { PlatformLayer, Runtime } from "./runtime.ts";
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
  config: SandboxConfig,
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
  config: SandboxConfig,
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

interface Shared {
  readonly base: BaseFolder;
  readonly config: SandboxConfig;
  readonly live: Map<string, Live>;
  readonly named: Map<string, string>;
  readonly provider: string;
  readonly run: ReturnType<typeof startRuntime>["run"];
  readonly runtime: Runtime;
}

const closeThenRemove = Effect.fnUntraced(function* closeThenRemoveFolders(
  { base, config, live, named }: Shared,
  id: string
) {
  const entry = live.get(id);

  if (entry !== undefined) {
    live.set(id, { ...entry, closed: true });

    yield* entry.sandbox.close;
  }

  yield* removeSandbox(
    config,
    base,
    Option.map(Option.fromUndefinedOr(entry), ({ sandbox }) => sandbox.record),
    id
  );

  live.delete(id);

  if (entry?.name !== undefined && named.get(entry.name) === id) {
    named.delete(entry.name);
  }
}, Effect.uninterruptible);

const destroyRoot = (shared: Shared, id: string) =>
  oneAtATime(id, closeThenRemove(shared, id));

const destroyOwn = (shared: Shared, sandbox: Sandbox) => {
  const earlier = Ref.makeUnsafe<
    Exit.Exit<void, Effect.Error<ReturnType<typeof closeThenRemove>>>
  >(Exit.void);

  return oneAtATime(
    sandbox.root,
    Effect.suspend(() => {
      const held = shared.live.get(sandbox.root)?.sandbox;

      if (held === sandbox) {
        return Effect.onExit(closeThenRemove(shared, sandbox.root), (exit) =>
          Ref.set(earlier, exit)
        );
      }

      return held === undefined
        ? Effect.void
        : Effect.flatten(Ref.get(earlier));
    })
  );
};

const isOpen = ({ live }: Shared, sandbox: Sandbox) => {
  const entry = live.get(sandbox.root);

  return entry?.sandbox === sandbox && !entry.closed;
};

const adopt = (
  shared: Shared,
  sandbox: Sandbox,
  env: Readonly<Record<string, string>>,
  name: string | undefined
) => {
  const { config, live, named, provider, run, runtime } = shared;
  const destroy = destroyOwn(shared, sandbox);

  const handle = makeHandle({
    createEnv: env,
    destroy: async () => {
      await run(destroy);
    },
    isLive: () => isOpen(shared, sandbox),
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
};

const createNew = (
  shared: Shared,
  input: SandboxCreateInput,
  name: string | undefined
) =>
  Effect.uninterruptibleMask((restore) =>
    restore(
      createSandbox(shared.provider, shared.config, shared.base, input)
    ).pipe(
      Effect.map((sandbox) => adopt(shared, sandbox, input.env ?? {}, name))
    )
  );

const replace = Effect.fnUntraced(function* destroyThenCreate(
  shared: Shared,
  name: string,
  input: SandboxCreateInput
) {
  const previous = shared.named.get(name);

  if (previous !== undefined) {
    yield* destroyRoot(shared, previous);

    shared.named.delete(name);
  }

  return yield* createNew(shared, input, name);
});

const reopen = (shared: Shared, id: string) =>
  Effect.uninterruptibleMask((restore) =>
    restore(reopenSandbox(shared.config, shared.base, id)).pipe(
      Effect.map(
        Option.map((sandbox) => adopt(shared, sandbox, {}, undefined))
      ),
      Effect.map(Option.getOrNull)
    )
  );

const resumeRoot = Effect.fnUntraced(function* reopenOrCheckHeld(
  shared: Shared,
  id: string
) {
  const entry = shared.live.get(id);

  if (entry === undefined || entry.closed) {
    return yield* reopen(shared, id);
  }

  return (yield* isResumable(shared.config, shared.base, id))
    ? entry.handle
    : null;
});

export const makeProvider = (
  provider: string,
  platform: PlatformLayer,
  config: SandboxConfig
) => {
  const { run, runtime } = startRuntime(platform);

  const shared: Shared = {
    base: pinnedBaseFolder(config),
    live: new Map(),
    named: new Map(),
    config,
    provider,
    run,
    runtime,
  };

  return {
    capabilities: () => capabilitiesOf(config),
    create: async (input) =>
      await run(
        input.id === undefined
          ? createNew(shared, input, undefined)
          : oneAtATime(`name ${input.id}`, replace(shared, input.id, input)),
        input.signal
      ),
    destroy: async ({ id, signal }) => {
      await run(destroyRoot(shared, id), signal);
    },
    name: provider,
    resume: async ({ id, signal }) =>
      await run(oneAtATime(id, resumeRoot(shared, id)), signal),
  } satisfies SandboxProvider;
};
