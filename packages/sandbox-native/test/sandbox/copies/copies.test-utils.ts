import { expect } from "@effect/vitest";
import type {
  SandboxHandle,
  SandboxProvider,
  SandboxRestoreInput,
} from "@tanstack/ai-sandbox";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { identity } from "effect/Function";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";

import type { Platform } from "../../../src/platform/platform.ts";
import { quote, state } from "../../native.test-utils.ts";
import { isLinux } from "../../platform.test-utils.ts";
import type { NativeSandboxOptions } from "../../platform.test-utils.ts";
import {
  eventually,
  hostWithCommands,
  onHost,
  providerWith,
  recordOf,
} from "../../sandbox.test-utils.ts";

const RecordFields = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.Unknown)
);

export const sh = Effect.fnUntraced(function* runOnHost(
  script: string,
  args: readonly string[]
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  return yield* spawner.string(
    ChildProcess.make("/bin/sh", ["-c", script, "sh", ...args])
  );
}, Effect.provide(hostWithCommands));

export const createWorld = Effect.acquireRelease(
  onHost(
    Effect.gen(function* createFolders() {
      const fs = yield* FileSystem.FileSystem;

      const root = yield* fs.realPath(
        yield* fs.makeTempDirectory({ prefix: "sandbox-copies-" })
      );

      const base = `${root}/boxes`;
      const dir = `${root}/dir`;

      yield* fs.makeDirectory(base);

      yield* fs.makeDirectory(dir);

      return { base, dir, root };
    })
  ),
  ({ root }) =>
    sh('chmod -R u+rwx "$1"; rm -rf "$1"', [root]).pipe(Effect.orDie)
);

const listScript = `cd "$1" && find . -print | LC_ALL=C sort | while IFS= read -r at; do
  if [ -L "$at" ]; then echo "link $at to $(readlink "$at")"
  elif [ -d "$at" ]; then echo "folder $at $(ls -ld "$at" | cut -c 1-10)"
  elif [ -p "$at" ]; then echo "fifo $at"
  elif [ -f "$at" ]; then echo "file $at $(ls -ld "$at" | cut -c 1-10) $(cksum < "$at")"
  else echo "other $at"; fi
done`;

export const treeOf = (folder: string) => sh(listScript, [folder]);

export const homeOf = (box: SandboxHandle) => `${box.id}/home`;

export const workspaceOf = (box: SandboxHandle) => `${box.id}/workspace`;

export const treesOf = (box: SandboxHandle) =>
  Effect.all({
    home: treeOf(homeOf(box)),
    workspace: treeOf(workspaceOf(box)),
  });

const missing = (method: string) => () =>
  new Error(`the sandbox has no ${method}()`);

const methodOf = <A>(method: A | undefined, name: string) =>
  Option.getOrThrowWith(Option.fromUndefinedOr(method), missing(name));

export const forkOf = async (
  box: SandboxHandle,
  signal: AbortSignal = new AbortController().signal
) => await methodOf(box.fork, "fork")({ signal });

export const snapshotOf = async (
  box: SandboxHandle,
  label?: string,
  signal: AbortSignal = new AbortController().signal
) => await methodOf(box.snapshot, "snapshot")(label, { signal });

export const restoreWith = async (
  provider: SandboxProvider,
  input: SandboxRestoreInput
) => await methodOf(provider.restoreSnapshot, "restoreSnapshot")(input);

export const removeWith = async (
  provider: SandboxProvider,
  snapshotId: string
) => {
  await methodOf(provider.deleteSnapshot, "deleteSnapshot")({ snapshotId });
};

export const run = (box: SandboxHandle, command: string) =>
  Effect.promise(async () => await box.process.exec(command));

export const runInBox = Effect.fnUntraced(function* runAndExpectSuccess(
  box: SandboxHandle,
  command: string
) {
  const { exitCode, stderr, stdout } = yield* run(box, command);

  expect({ exitCode, stderr }).toStrictEqual({ exitCode: 0, stderr: "" });

  return stdout;
});

export const rejection = <A>(attempt: () => Promise<A>) =>
  Effect.tryPromise({
    try: attempt,
    catch: (cause) => (cause instanceof Error ? cause.message : "no error"),
  }).pipe(
    Effect.match({ onFailure: identity<string>, onSuccess: () => "resolved" })
  );

export const attackOn = (folder: string, file: string) => {
  const at = quote(folder);

  return [
    `echo changed > ${at}/${file}`,
    `echo new > ${at}/new`,
    `chmod 777 ${at}/${file}`,
    `rm -rf ${at}`,
    `mv ${at} ${at}-moved`,
    "echo tried",
  ].join("\n");
};

export const foldersIn = (base: string) =>
  onHost(
    FileSystem.FileSystem.pipe(Effect.flatMap((fs) => fs.readDirectory(base)))
  );

export const recordsIn = (base: string) =>
  isLinux
    ? sh('grep -lF -- "$1/" "$2"/*.json | wc -l', [base, state]).pipe(
        Effect.map(Number)
      )
    : Effect.map(foldersIn(base), ({ length }) => length);

export type CopyTools = Platform["Service"]["fileTools"]["copy"];

export const providerWithCopyTools = (
  options: NativeSandboxOptions,
  change: (tools: CopyTools) => Partial<CopyTools>
) =>
  providerWith(
    ({ fileTools }) => ({
      fileTools: {
        ...fileTools,
        copy: { ...fileTools.copy, ...change(fileTools.copy) },
      },
    }),
    options
  );

export const providerCopyingWith = (
  options: NativeSandboxOptions,
  script: (command: string) => string
) =>
  providerWithCopyTools(options, ({ command }) => ({
    command: `/bin/sh -c "${script(command)}" sh`,
  }));

export const recordFieldsOf = (root: string) =>
  recordOf(root).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(RecordFields)),
    Effect.orDie
  );

export const providerPausingCopies = (options: NativeSandboxOptions) =>
  providerCopyingWith(
    options,
    (copy) =>
      String.raw`for to; do :; done; case \"\$to\" in */workspace) : > \"\$to/started\"; while [ ! -e \"\$to/go\" ]; do sleep 0.05; done; rm \"\$to/started\" \"\$to/go\";; esac; exec ${copy} \"\$@\"`
  );

export const whilePaused = Effect.fnUntraced(function* actWhilePaused<A, B>(
  base: string,
  copying: () => Promise<A>,
  act: (half: string) => Effect.Effect<B>
) {
  const copy = yield* Effect.forkScoped(Effect.promise(copying));

  const started = yield* eventually(
    sh('find "$1" -path "*/workspace/started"', [base]),
    (found) => found !== "",
    "4 seconds"
  );

  const half = started.trim().slice(0, -"/started".length);

  const acted = yield* act(half);

  yield* sh(': > "$1/go"', [half]);

  return { made: yield* Fiber.join(copy), acted, half };
});
