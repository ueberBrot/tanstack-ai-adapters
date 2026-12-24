import * as Effect from "effect/Effect";

import { expandPaths } from "../platform/options.ts";
import type { SandboxConfig } from "../platform/options.ts";
import type { SandboxRecord } from "../platform/record.ts";
import type { BaseFolder } from "../workspace/baseFolder.ts";
import type { SandboxAccess } from "../workspace/folders.ts";
import { restorableRecord } from "../workspace/recorded.ts";
import { placeCopy, Places } from "./place.ts";
import { openSandbox } from "./sandbox.ts";
import type { Sandbox } from "./sandbox.ts";

export const forkSandbox = (
  options: SandboxConfig,
  base: BaseFolder,
  { record: from }: Sandbox
) =>
  openSandbox(
    options,
    Places.Copy({ access: from, mount: "Fork", base, from })
  );

export const snapshotSandbox = Effect.fnUntraced(function* snapshot(
  options: SandboxConfig,
  base: BaseFolder,
  { record }: Sandbox
) {
  const config = yield* expandPaths(options);

  return yield* placeCopy(config, record, base, record, "Snapshot");
}, Effect.scoped);

export const restoreSandbox = Effect.fnUntraced(function* restore(
  options: SandboxConfig,
  base: BaseFolder,
  id: string,
  narrowed: (record: SandboxRecord) => SandboxAccess
) {
  const from = yield* restorableRecord(
    options,
    base,
    id,
    (record) => narrowed(record).network
  );

  return yield* openSandbox(
    options,
    Places.Copy({ access: narrowed(from), mount: "Clone", base, from })
  );
});
