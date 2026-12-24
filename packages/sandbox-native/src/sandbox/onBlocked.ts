import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Host from "effect/net/Host";

import type { Blocked } from "../net/blocked.ts";
import type { BlockedRequest } from "../net/BlockedRequest.ts";
import type { SandboxConfig } from "../platform/options.ts";

export type BlockedListener = (blocked: Blocked) => void;

export const callListeners =
  (listeners: ReadonlySet<BlockedListener>) => (blocked: Blocked) =>
    Effect.sync(() => {
      for (const listener of listeners) {
        listener(blocked);
      }
    });

export const blockedRequest = (
  sandboxId: string,
  { destination, reason }: Blocked
) =>
  ({
    host: Host.formatHost(destination.host),
    port: destination.port,
    reason,
    sandboxId,
  }) satisfies BlockedRequest;

export const callOnBlocked = (
  onBlocked: SandboxConfig["onBlocked"],
  sandboxId: string,
  blocked: Blocked
) =>
  Effect.tryPromise(async () => {
    await onBlocked?.(blockedRequest(sandboxId, blocked));
  }).pipe(
    Effect.catch(({ cause }) =>
      Effect.logWarning("network.onBlocked failed", Cause.fail(cause))
    )
  );
