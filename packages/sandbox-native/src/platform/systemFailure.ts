import * as PlatformError from "effect/PlatformError";

export const systemFailure = (
  reason: PlatformError.SystemErrorTag,
  details: Omit<Parameters<typeof PlatformError.systemError>[0], "_tag">
) => PlatformError.systemError({ _tag: reason, ...details });
