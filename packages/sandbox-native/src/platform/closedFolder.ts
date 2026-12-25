import * as Effect from "effect/Effect";
import type { PlatformError } from "effect/PlatformError";

import { RulesRefused } from "./rules.ts";

export const closedFolder = (provider: string, at: string, folder: string) =>
  new RulesRefused({
    message: `${provider}: the rules for ${JSON.stringify(at)} cannot be set up, because your user does not have every right on the folder ${JSON.stringify(folder)}. Run chmod u+rwx ${JSON.stringify(folder)}`,
  });

export const refuseClosed =
  (provider: string, at: string, folder: string) =>
  <A, R>(self: Effect.Effect<A, PlatformError | RulesRefused, R>) =>
    Effect.catchReason(self, "PlatformError", "PermissionDenied", () =>
      Effect.fail(closedFolder(provider, at, folder))
    );
