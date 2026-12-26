import * as Effect from "effect/Effect";
import type { PlatformError } from "effect/PlatformError";
import * as CommandLine from "effect/process/CommandLine";
import * as Result from "effect/Result";

import { RulesRefused } from "./rules.ts";

const isPlain = (folder: string) =>
  /^[\p{L}\p{M}\p{N} _@+:,./-]+$/u.test(folder);

const openingOf = (folder: string) =>
  CommandLine.join(["chmod", "u+rwx", folder]).pipe(
    Result.filterOrFail(
      () => isPlain(folder),
      () => "a name that a shell or a terminal can act on"
    ),
    Result.match({
      onFailure: () => "give your user every right on it",
      onSuccess: (line) => `run: ${line}`,
    })
  );

export const closedFolder = (provider: string, at: string, folder: string) =>
  new RulesRefused({
    message: `${provider}: the rules for ${JSON.stringify(at)} cannot be set up, because your user does not have every right on the folder ${JSON.stringify(folder)}. If this folder is not yours, take the path out of your options. If it is yours, ${openingOf(folder)}`,
  });

export const refuseClosed =
  (provider: string, at: string, folder: string) =>
  <A, R>(self: Effect.Effect<A, PlatformError | RulesRefused, R>) =>
    Effect.catchReason(self, "PlatformError", "PermissionDenied", () =>
      Effect.fail(closedFolder(provider, at, folder))
    );
