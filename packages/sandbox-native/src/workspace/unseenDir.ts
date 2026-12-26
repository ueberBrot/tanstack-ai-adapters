import * as Data from "effect/Data";
import * as Effect from "effect/Effect";

import { Platform } from "../platform/platform.ts";
import { typeIfThere } from "./disk.ts";

class DirNotSeen extends Data.TaggedError("DirNotSeen")<{
  readonly dir: string;
  readonly provider: string;
}> {
  override get message() {
    return `${this.provider}: cannot remove ${JSON.stringify(this.dir)}: your user may not look at it. Give your user the right to look at it and to enter the folders above it, then call destroy() again`;
  }
}

export const refuseUnseen = Effect.fnUntraced(function* rejectUnseen(
  dir: string
) {
  const { name: provider } = yield* Platform;

  yield* typeIfThere(dir).pipe(
    Effect.catchReason(
      "PlatformError",
      "PermissionDenied",
      () => Effect.fail(new DirNotSeen({ dir, provider })),
      () => Effect.succeedNone
    )
  );
});
