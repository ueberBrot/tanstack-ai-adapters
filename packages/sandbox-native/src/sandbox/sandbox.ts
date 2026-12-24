import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Record from "effect/Record";
import * as Scope from "effect/Scope";

import type { Blocked } from "../net/blocked.ts";
import { withModelHosts } from "../net/policy/modelHosts.ts";
import { relayPort } from "../net/reservedPorts.ts";
import { SharedProxy } from "../net/sharedProxy.ts";
import { fileCommandRunner } from "../platform/fileCommand.ts";
import { Networks } from "../platform/network.ts";
import { expandPaths, isRelativePattern } from "../platform/options.ts";
import type { SandboxConfig } from "../platform/options.ts";
import { Platform } from "../platform/platform.ts";
import type { SandboxRecord } from "../platform/record.ts";
import { RulesRefused } from "../platform/rules.ts";
import type { ProfileInput } from "../platform/rules.ts";
import type { BaseFolder } from "../workspace/baseFolder.ts";
import type { FileCommands } from "../workspace/files.ts";
import type { SandboxAccess } from "../workspace/folders.ts";
import {
  addedWriteFolders,
  deniedPaths,
  isWithinOnDisk,
  lookupOf,
} from "../workspace/paths.ts";
import { removeRecorded, resumableRecord } from "../workspace/recorded.ts";
import { createFolderWatch } from "../workspace/watch.ts";
import { createWorkspacePaths } from "../workspace/workspacePaths.ts";
import { startCommand } from "./command.ts";
import type { CommandRunner, CommandSettings } from "./command.ts";
import { keptHostVariables } from "./environment.ts";
import { callOnBlocked } from "./onBlocked.ts";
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
        message: `${platform.name}: ${JSON.stringify(denied)} in secrets.deny.files holds ${JSON.stringify(folder)}, a folder of the sandbox, so no command could use it: deny a folder further below, or choose another baseDir or dir`,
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

const hostVariables = (names: readonly string[]) =>
  Effect.all(
    Record.fromIterableWith(names, (name) => [
      name,
      Config.option(Config.String(name)),
    ])
  ).pipe(Effect.map(Record.getSomes));

const offline = Networks.Offline();

const proxyNetwork = (
  address: NetAddress.SocketAddress,
  localBinding: boolean,
  bridgePorts: () => readonly number[]
) =>
  NetAddress.isUnixPathAddress(address)
    ? Networks.Proxy({
        port: relayPort,
        relay: { socket: address.path, bridgePorts },
        localBinding,
      })
    : Networks.Proxy({ localBinding, port: address.port });

export const openSandbox = Effect.fnUntraced(function* openSandbox(
  options: SandboxConfig,
  place: Place
) {
  const proxy = yield* SharedProxy;
  const scope = yield* Scope.make("sequential");

  const bridgePorts = new Set<number>();
  const openBridgePorts = () => [...bridgePorts];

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

    const access = Places.$is("Existing")(place) ? place.record : place.access;

    const network = access.network
      ? yield* proxy
          .attach(
            {
              allow: withModelHosts(options.policy.allow, access.adapter),
              bridgePorts: openBridgePorts,
              onBlocked,
            },
            yield* platform.listener
          )
          .pipe(
            Effect.map((channel) =>
              proxyNetwork(
                channel.address,
                options.localBinding,
                openBridgePorts
              )
            )
          )
      : offline;

    const { home, record, root, temp, workspace } = yield* placeFolders(
      config,
      place
    );

    yield* Deferred.succeed(placed, root);

    const host = yield* hostVariables([
      ...keptHostVariables,
      ...config.passEnv,
    ]);

    const denied = yield* deniedPaths(config.denyFiles);
    const unreadable = denied.paths;

    const unwritable = yield* deniedPaths([
      ...config.denyWrite.filter((entry) => !isRelativePattern(entry)),
      ...(record.mount === "Fork" ? Option.toArray(config.dir) : []),
    ]);

    const own = [workspace, home, temp];

    yield* refuseDenied(unreadable, own);

    const { added, nested } = yield* addedWriteFolders(config.allowWrite, own);

    const listed = added.map(({ end }) => end);

    if (config.snapshots) {
      yield* refuseWritableBase(listed, root);
    }

    const writable = [
      ...(access.writeWorkspace ? [workspace] : []),
      home,
      temp,
    ];

    const waypoints = [
      ...added,
      ...Option.toArray(toDir),
      denied,
      unwritable,
    ].flatMap((lookup) => lookup.waypoints);

    const writeDenied = {
      except: [home, temp],
      paths: unwritable.paths,
      patterns: config.denyWrite.filter(isRelativePattern),
      roots: [
        ...(Option.isSome(config.dir) ? [workspace] : []),
        ...listed,
        ...nested,
      ],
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

    const copies = yield* Scope.fork(scope, "parallel");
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
      start: (command: string, settings: CommandSettings) =>
        startCommand(runner, command, settings),
      watch,
      bridgePorts,
      copies,
      file,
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
