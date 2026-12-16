import * as Effect from "effect/Effect";
import * as Host from "effect/net/Host";

import type { Blocked } from "../net/blocked.ts";
import type { SandboxConfig } from "../platform/options.ts";

export const callOnBlocked = (
  onBlocked: SandboxConfig["onBlocked"],
  sandboxId: string,
  { destination, reason }: Blocked
) =>
  Effect.tryPromise(async () => {
    await onBlocked?.({
      host: Host.formatHost(destination.host),
      port: destination.port,
      reason,
      sandboxId,
    });
  }).pipe(
    Effect.catch(({ cause }) =>
      Effect.logWarning("network.onBlocked failed", cause)
    )
  );
