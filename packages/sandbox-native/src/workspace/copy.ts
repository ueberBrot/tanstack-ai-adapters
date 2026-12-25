import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";

import { fileCommandRunner, shell } from "../platform/fileCommand.ts";
import type { SandboxConfig } from "../platform/options.ts";
import { Platform } from "../platform/platform.ts";
import { deniedPaths } from "./deniedPaths.ts";
import { typeIfThere } from "./disk.ts";
import { isInAnyOnDisk, isWithinOnDisk } from "./paths.ts";

export class CopyFailed extends Data.TaggedError("CopyFailed")<{
  readonly from: string;
  readonly provider: string;
  readonly reason: string;
}> {
  override get message() {
    return `${this.provider}: cannot copy ${JSON.stringify(this.from)}: ${this.reason.trim()}`;
  }
}

interface Copied {
  readonly from: string;
  readonly to: string;
}

interface Listed extends Copied {
  readonly skipped: readonly string[];
}

const listedFolders: (
  copied: Copied,
  denied: readonly string[]
) => Effect.Effect<
  readonly Listed[],
  PlatformError,
  FileSystem.FileSystem | Path.Path | Platform
> = Effect.fnUntraced(function* foldersAboveDenied({ from, to }, denied) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* Platform;

  const below = denied.filter((at) => isWithinOnDisk(platform, path, from, at));

  if (below.length === 0) {
    return [{ from, to, skipped: [] }];
  }

  const skipped: string[] = [];
  const deeper: Listed[] = [];

  for (const name of yield* fs.readDirectory(from)) {
    const at = path.join(from, name);
    const isDenied = isInAnyOnDisk(platform, path, below, at);

    const isAbove =
      below.some((target) => isWithinOnDisk(platform, path, at, target)) &&
      Option.contains(yield* typeIfThere(at), "Directory");

    if (isDenied || isAbove) {
      skipped.push(at);
    }

    if (!isDenied && isAbove) {
      deeper.push(
        ...(yield* listedFolders({ from: at, to: path.join(to, name) }, below))
      );
    }
  }

  return [{ from, skipped, to }, ...deeper];
});

const copyScript = (command: string) =>
  [
    'from="$1"; to="$2"; shift 2',
    'if [ ! -d "$to" ]; then',
    '  if [ ! -d "$from" ]; then exit 0; fi',
    '  mkdir -- "$to" || exit 1',
    "fi",
    'if [ ! -r "$from" ] || [ ! -x "$from" ]; then echo "$from: Permission denied" >&2; exit 1; fi',
    'for at in "$from"/* "$from"/.[!.]* "$from"/..?*; do',
    '  if [ ! -e "$at" ] && [ ! -L "$at" ]; then continue; fi',
    '  for skipped; do [ "$at" != "$skipped" ] || continue 2; done',
    `  printf '%s\\0' "$at"`,
    `done | xargs -0 -r /bin/sh -c 'to="$1"; shift; exec ${command} -- "$@" "$to"' sh "$to"`,
  ].join("\n");

const forEachPair = (step: string) =>
  ['while [ "$#" -gt 0 ]; do', `  ${step}`, "  shift 2", "done"].join("\n");

const modesScript = (modeOf: string) =>
  forEachPair(
    [
      'if [ ! -d "$1" ] && [ -d "$2" ]; then rmdir -- "$2"; fi',
      `if [ -d "$1" ] && [ -d "$2" ]; then chmod "$(${modeOf} -- "$1")" "$2" || exit 1; fi`,
    ].join("; ")
  );

const timesScript = forEachPair(
  'if [ -d "$1" ] && [ -d "$2" ]; then touch -r "$1" "$2" || exit 1; fi'
);

export const copyFolders = Effect.fnUntraced(function* copyWithoutDenied(
  config: SandboxConfig,
  root: string,
  copies: readonly { readonly from: string; readonly to: string }[]
) {
  const platform = yield* Platform;
  const { command, modeOf, tidy } = platform.fileTools.copy;

  const { paths: unreadable } = yield* deniedPaths([
    ...config.denyFiles,
    ...(yield* platform.stateFolders),
  ]);

  const runInRoot = fileCommandRunner(
    platform.fileCommand({
      unreadable,
      folders: [root],
      pinned: [root],
      readable: copies.map(({ from }) => from),
      waypoints: [],
    }),
    "/"
  );

  const run = (from: string, script: string, args: readonly string[]) =>
    runInRoot(shell(script, args)).pipe(
      Effect.filterOrFail(
        ({ exitCode }) => exitCode === 0,
        ({ stderr }) =>
          new CopyFailed({ from, provider: platform.name, reason: stderr })
      )
    );

  const targets = copies.map(({ to }) => to);

  const listed = (yield* Effect.all(
    copies.map((copied) => listedFolders(copied, unreadable))
  )).flat();

  const deepestFirst = listed
    .toReversed()
    .flatMap(({ from, to }) => [from, to]);

  yield* Effect.forEach(
    listed,
    ({ from, skipped, to }) =>
      run(from, copyScript(command), [from, to, ...skipped]),
    { discard: true }
  ).pipe(
    Effect.andThen(run(root, modesScript(modeOf), deepestFirst)),
    Effect.andThen(run(root, tidy, targets)),
    Effect.onError(() =>
      Effect.ignore(run(root, `chmod u+rwx "$@"; ${tidy}`, targets))
    )
  );

  yield* run(root, timesScript, deepestFirst);
});
