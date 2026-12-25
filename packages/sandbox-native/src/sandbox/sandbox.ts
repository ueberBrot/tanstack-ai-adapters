import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Record from "effect/Record";
import * as Scope from "effect/Scope";

import type { Blocked } from "../net/blocked.ts";
import { fileCommandRunner } from "../platform/fileCommand.ts";
import { expandPaths, isRelativePattern } from "../platform/options.ts";
import type { SandboxConfig } from "../platform/options.ts";
import { Platform } from "../platform/platform.ts";
import type { SandboxRecord } from "../platform/record.ts";
import { RulesRefused } from "../platform/rules.ts";
import type { ProfileInput } from "../platform/rules.ts";
import { writtenBaseFolder } from "../workspace/baseFolder.ts";
import type { BaseFolder } from "../workspace/baseFolder.ts";
import { deniedPaths, deniedThroughLinks } from "../workspace/deniedPaths.ts";
import type { FileCommands } from "../workspace/files.ts";
import type { SandboxAccess } from "../workspace/folders.ts";
import {
  addedWriteFolders,
  isWithinOnDisk,
  lookupOf,
} from "../workspace/paths.ts";
import { removeRecorded, resumableRecord } from "../workspace/recorded.ts";
import { createFolderWatch } from "../workspace/watch.ts";
import { createWorkspacePaths } from "../workspace/workspacePaths.ts";
import { startCommand } from "./command.ts";
import type { CommandRunner, CommandSettings } from "./command.ts";
import { keptHostVariables } from "./environment.ts";
import { openNetwork } from "./network.ts";
import { callListeners, callOnBlocked } from "./onBlocked.ts";
import type { BlockedListener } from "./onBlocked.ts";
import { placeFolders, Places } from "./place.ts";
import type { Place } from "./place.ts";

const refuseDenied = Effect.fnUntraced(function* checkDenied(
  unreadable: readonly string[],
  own: readonly string[]
) {
  const path = yield* Path.Path;
  const platform = yield* Platform;

  for (const denied of unreadable) {
    const folder = own.find((at) => isWithinOnDisk(platform, path, denied, at));

    if (folder !== undefined) {
      yield* new RulesRefused({
        message: `${platform.name}: ${JSON.stringify(denied)} is denied to commands and holds ${JSON.stringify(folder)}, a folder of the sandbox, so no command could use it: deny a folder further below in secrets.deny.files, or choose another baseDir or dir`,
      });
    }
  }
});

const refuseWritableBase = Effect.fnUntraced(function* checkBaseOfSnapshots(
  writable: readonly string[],
  root: string
) {
  const path = yield* Path.Path;
  const platform = yield* Platform;

  const folder = writable.find((at) =>
    isWithinOnDisk(platform, path, at, root)
  );

  if (folder !== undefined) {
    yield* new RulesRefused({
      message: `${platform.name}: ${JSON.stringify(folder)} in filesystem.allowWrite holds ${JSON.stringify(path.dirname(root))}, where snapshots: true keeps the snapshots, so a command could change one: choose a baseDir outside filesystem.allowWrite`,
    });
  }
});

const sourceFolders = Effect.fnUntraced(function* foldersOfSource(
  { dir }: SandboxConfig,
  { mount, sourceDir }: SandboxRecord
) {
  const given = yield* deniedPaths(mount === "Fork" ? Option.toArray(dir) : []);

  const recorded = yield* deniedPaths(Option.toArray(sourceDir)).pipe(
    Effect.orElseSucceed(() => ({
      paths: Option.toArray(sourceDir),
      waypoints: [],
    }))
  );

  return {
    paths: [...given.paths, ...recorded.paths],
    waypoints: [...given.waypoints, ...recorded.waypoints],
  };
});

const hostVariables = (names: readonly string[]) =>
  Effect.all(
    Record.fromIterableWith(names, (name) => [
      name,
      Config.option(Config.String(name)),
    ])
  ).pipe(Effect.map(Record.getSomes));

export const openSandbox = Effect.fnUntraced(function* openSandbox(
  options: SandboxConfig,
  place: Place
) {
  const scope = yield* Scope.make("sequential");

  const bridgePorts = new Set<number>();

  const blockedListeners = new Set<BlockedListener>();

  const placed = yield* Deferred.make<string>();

  const onBlocked = (blocked: Blocked) =>
    Deferred.await(placed).pipe(
      Effect.flatMap((id) => callOnBlocked(options.onBlocked, id, blocked))
    );

  return yield* Effect.gen(function* attachThenBuild() {
    const platform = yield* Platform;

    yield* platform.check;

    const config = yield* expandPaths(options);

    const toDir = yield* config.dir.pipe(
      Option.map(lookupOf),
      Effect.transposeOption
    );

    const toBase = yield* lookupOf(yield* writtenBaseFolder(config));

    const access = Places.$is("Existing")(place) ? place.record : place.access;

    const { hostPortOf, network } = yield* openNetwork(options, access, {
      bridgePorts: () => [...bridgePorts],
      emitBlocked: callListeners(blockedListeners),
      onBlocked,
    });

    const { home, record, root, temp, workspace } = yield* placeFolders(
      config,
      place
    );

    yield* Deferred.succeed(placed, root);

    const host = yield* hostVariables([
      ...keptHostVariables,
      ...config.passEnv,
    ]);

    const denied = yield* deniedPaths([
      ...config.denyFiles,
      ...(yield* platform.stateFolders),
    ]);

    const unreadable = denied.paths;

    const unwritable = yield* deniedPaths(
      config.denyWrite.filter((entry) => !isRelativePattern(entry))
    );

    const sources = yield* sourceFolders(config, record);

    const own = [workspace, home, temp];

    yield* refuseDenied(unreadable, own);

    const { added, nested } = yield* addedWriteFolders(
      config.allowWrite,
      own,
      sources.paths
    );

    const listed = added.map(({ end }) => end);

    if (config.snapshots) {
      yield* refuseWritableBase(listed, root);
    }

    const writable = [
      ...(access.writeWorkspace ? [workspace] : []),
      home,
      temp,
    ];

    const patterns = config.denyWrite.filter(isRelativePattern);

    const roots = [
      ...(Option.isSome(config.dir) ? [workspace] : []),
      ...listed,
      ...nested,
    ];

    const linked = yield* deniedThroughLinks(roots, patterns, [
      workspace,
      ...listed,
    ]);

    const waypoints = [
      ...added,
      ...Option.toArray(toDir),
      toBase,
      denied,
      unwritable,
      sources,
      linked,
    ].flatMap((lookup) => lookup.waypoints);

    const writeDenied = {
      except: [home, temp],
      paths: Arr.dedupe([
        ...unwritable.paths,
        ...sources.paths,
        ...linked.paths,
      ]),
      patterns,
      roots,
    };

    const rules = {
      allowWrite: listed,
      keychain: config.keychain,
      pinned: own,
      sockets: Option.isSome(config.dir) ? [home, temp] : writable,
      trustd: config.trustd,
      writeDenied,
      network,
      unreadable,
      waypoints,
      writable,
    } satisfies ProfileInput;

    yield* platform.prepare(rules);

    const fileRules = {
      folders: own,
      pinned: own,
      unreadable,
      waypoints,
      writeDenied,
    };

    const file = {
      read: fileCommandRunner(
        platform.fileCommand({ ...fileRules, readOnly: true }),
        temp
      ),
      write: fileCommandRunner(platform.fileCommand(fileRules), temp),
    } satisfies FileCommands;

    const paths = yield* createWorkspacePaths(
      [...Arr.getSomes([options.dir, config.dir]), access.workspaceRoot],
      workspace,
      home,
      unreadable
    );

    const calls = yield* Scope.fork(scope, "parallel");
    const commands = yield* Scope.fork(scope, "parallel");

    const watch = yield* createFolderWatch(commands, paths);

    const runner: CommandRunner = {
      defaults: platform.variables(rules),
      launchOf: platform.command(rules),
      commands,
      config,
      home,
      host,
      paths,
      network,
      temp,
      workspace,
    };

    return {
      close: Scope.close(scope, Exit.void),
      fileTools: platform.fileTools,
      reportBlocked: options.reportBlocked,
      start: (command: string, settings: CommandSettings) =>
        startCommand(runner, command, settings),
      watch,
      blockedListeners,
      bridgePorts,
      calls,
      file,
      hostPortOf,
      network,
      paths,
      record,
      root,
      workspace,
    };
  }).pipe(
    Scope.provide(scope),
    Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause)))
  );
});

export type Sandbox = Effect.Success<ReturnType<typeof openSandbox>>;

export const createSandbox = (
  options: SandboxConfig,
  access: SandboxAccess,
  base: BaseFolder
) => openSandbox(options, Places.New({ access, base }));

export const resumeSandbox = Effect.fnUntraced(function* resume(
  options: SandboxConfig,
  base: BaseFolder,
  id: string
) {
  const record = yield* resumableRecord(yield* expandPaths(options), base, id);

  if (Option.isNone(record)) {
    return Option.none<Sandbox>();
  }

  return Option.some(
    yield* openSandbox(options, Places.Existing({ record: record.value }))
  );
});

export const isResumable = Effect.fnUntraced(function* recordStillOpens(
  options: SandboxConfig,
  base: BaseFolder,
  id: string
) {
  return Option.isSome(
    yield* resumableRecord(yield* expandPaths(options), base, id)
  );
});

export const removeSandbox = Effect.fnUntraced(function* remove(
  options: SandboxConfig,
  base: BaseFolder,
  known: Option.Option<SandboxRecord>,
  id: string
) {
  const config = yield* expandPaths(options);

  yield* removeRecorded(config, base, known, id);
});
