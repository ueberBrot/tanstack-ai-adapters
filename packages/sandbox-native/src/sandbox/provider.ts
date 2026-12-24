import { DEFAULT_WORKSPACE_ROOT, resolveApproval } from "@tanstack/ai-sandbox";
import type {
  SandboxCreateInput,
  SandboxHandle,
  SandboxPolicy,
  SandboxProvider,
  SandboxRestoreInput,
} from "@tanstack/ai-sandbox";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import { Adapter } from "../net/policy/modelHosts.ts";
import type { SandboxConfig } from "../platform/options.ts";
import { pinnedBaseFolder } from "../workspace/baseFolder.ts";
import type { BaseFolder } from "../workspace/baseFolder.ts";
import { removeSnapshot } from "../workspace/recorded.ts";
import { acceptBridges } from "./bridges.ts";
import { forkSandbox, restoreSandbox, snapshotSandbox } from "./copies.ts";
import { capabilitiesOf, createHandle } from "./handle.ts";
import { oneAtATime } from "./locks.ts";
import { startRuntime } from "./runtime.ts";
import type { PlatformLayer, Runtime } from "./runtime.ts";
import {
  createSandbox,
  isResumable,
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

const accessOf = (provider: string, input: SandboxCreateInput) => ({
  adapter: Schema.decodeUnknownOption(Adapter)(input.adapterName),
  network: !isDenied(provider, input.policy, "network"),
  workspaceRoot: input.workspace?.root ?? DEFAULT_WORKSPACE_ROOT,
  writeWorkspace: !isDenied(provider, input.policy, "fileWrite"),
});

interface Live {
  readonly closed: boolean;
  readonly handle: SandboxHandle;
  readonly name: Option.Option<string>;
  readonly sandbox: Sandbox;
}

interface Shared {
  readonly base: BaseFolder;
  readonly config: SandboxConfig;
  readonly live: MutableHashMap.MutableHashMap<string, Live>;
  readonly named: MutableHashMap.MutableHashMap<string, string>;
  readonly provider: string;
  readonly run: ReturnType<typeof startRuntime>["run"];
  readonly runtime: Runtime;
}

const closeThenRemove = Effect.fnUntraced(function* closeThenRemoveFolders(
  { base, config, live, named }: Shared,
  id: string
) {
  const entry = MutableHashMap.get(live, id);

  if (Option.isSome(entry)) {
    MutableHashMap.set(live, id, { ...entry.value, closed: true });

    yield* entry.value.sandbox.close;
  }

  yield* removeSandbox(
    config,
    base,
    entry.pipe(Option.map(({ sandbox }) => sandbox.record)),
    id
  );

  MutableHashMap.remove(live, id);

  const name = entry.pipe(Option.flatMap((removed) => removed.name));

  if (Option.isSome(name)) {
    MutableHashMap.remove(named, name.value);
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
      const held = MutableHashMap.get(shared.live, sandbox.root);

      if (Option.exists(held, (entry) => entry.sandbox === sandbox)) {
        return Effect.onExit(closeThenRemove(shared, sandbox.root), (exit) =>
          Ref.set(earlier, exit)
        );
      }

      return Option.isNone(held)
        ? Effect.void
        : Effect.flatten(Ref.get(earlier));
    })
  );
};

const isOpen = ({ live }: Shared, sandbox: Sandbox) =>
  Option.exists(
    MutableHashMap.get(live, sandbox.root),
    (entry) => entry.sandbox === sandbox && !entry.closed
  );

const adopt = (
  shared: Shared,
  sandbox: Sandbox,
  env: Readonly<Record<string, string>>,
  name: Option.Option<string>
): SandboxHandle => {
  const { base, config, live, named, provider, run, runtime } = shared;
  const destroy = destroyOwn(shared, sandbox);

  const fork = Effect.uninterruptibleMask((restore) =>
    restore(forkSandbox(config, base, sandbox)).pipe(
      Effect.map((copy) => adopt(shared, copy, {}, Option.none()))
    )
  );

  const handle = createHandle({
    createEnv: env,
    destroy: async () => {
      await run(destroy);
    },
    isLive: () => isOpen(shared, sandbox),
    snapshot: snapshotSandbox(config, base, sandbox).pipe(
      Effect.map(({ root }) => root)
    ),
    config,
    fork,
    provider,
    runtime,
    sandbox,
  });

  acceptBridges(handle, sandbox);

  MutableHashMap.set(live, sandbox.root, {
    closed: false,
    handle,
    name,
    sandbox,
  });

  if (Option.isSome(name)) {
    MutableHashMap.set(named, name.value, sandbox.root);
  }

  return handle;
};

const createNew = (
  shared: Shared,
  input: SandboxCreateInput,
  name: Option.Option<string>
) =>
  Effect.uninterruptibleMask((restore) =>
    restore(
      createSandbox(
        shared.config,
        accessOf(shared.provider, input),
        shared.base
      )
    ).pipe(
      Effect.map((sandbox) => adopt(shared, sandbox, input.env ?? {}, name))
    )
  );

const replace = Effect.fnUntraced(function* destroyThenCreate(
  shared: Shared,
  name: string,
  input: SandboxCreateInput
) {
  const previous = MutableHashMap.get(shared.named, name);

  if (Option.isSome(previous)) {
    yield* destroyRoot(shared, previous.value);

    MutableHashMap.remove(shared.named, name);
  }

  return yield* createNew(shared, input, Option.some(name));
});

const reopen = (shared: Shared, id: string) =>
  Effect.uninterruptibleMask((restore) =>
    restore(resumeSandbox(shared.config, shared.base, id)).pipe(
      Effect.map(
        Option.map((sandbox) => adopt(shared, sandbox, {}, Option.none()))
      ),
      Effect.map(Option.getOrNull)
    )
  );

const restore = (shared: Shared, input: SandboxRestoreInput) => {
  const { base, config, provider } = shared;
  const { policy, snapshotId, workspace } = input;

  return Effect.uninterruptibleMask((restoreInterrupts) =>
    restoreInterrupts(
      restoreSandbox(config, base, snapshotId, (record) => ({
        adapter: record.adapter,
        network: record.network && !isDenied(provider, policy, "network"),
        workspaceRoot: workspace?.root ?? record.workspaceRoot,
        writeWorkspace:
          record.writeWorkspace && !isDenied(provider, policy, "fileWrite"),
      }))
    ).pipe(
      Effect.map((sandbox) =>
        adopt(shared, sandbox, input.env ?? {}, Option.none())
      )
    )
  );
};

const snapshotMethods = (shared: Shared) =>
  ({
    deleteSnapshot: async ({ signal, snapshotId }) => {
      await shared.run(
        oneAtATime(
          snapshotId,
          Effect.uninterruptible(removeSnapshot(shared.base, snapshotId))
        ),
        signal
      );
    },
    restoreSnapshot: async (input) =>
      await shared.run(
        oneAtATime(input.snapshotId, restore(shared, input)),
        input.signal
      ),
  }) satisfies Partial<SandboxProvider>;

const resumeRoot = Effect.fnUntraced(function* reopenOrCheckHeld(
  shared: Shared,
  id: string
) {
  const entry = MutableHashMap.get(shared.live, id);

  if (Option.isNone(entry) || entry.value.closed) {
    return yield* reopen(shared, id);
  }

  return (yield* isResumable(shared.config, shared.base, id))
    ? entry.value.handle
    : null;
});

export const createProvider = (
  provider: string,
  platform: PlatformLayer,
  config: SandboxConfig
) => {
  const { run, runtime } = startRuntime(platform, config.logger);

  const shared: Shared = {
    base: pinnedBaseFolder(config),
    live: MutableHashMap.empty(),
    named: MutableHashMap.empty(),
    config,
    provider,
    run,
    runtime,
  };

  const native = {
    capabilities: () => capabilitiesOf(config),
    create: async (input) =>
      await run(
        input.id === undefined
          ? createNew(shared, input, Option.none())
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

  return config.snapshots ? { ...native, ...snapshotMethods(shared) } : native;
};
