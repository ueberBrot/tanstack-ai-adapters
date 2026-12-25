import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { pipe } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as ChildProcess from "effect/process/ChildProcess";
import type { ChildProcessHandle } from "effect/process/ChildProcessSpawner";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { Listeners } from "../net/listener.ts";
import { publishThroughRelays } from "../net/ports.ts";
import { collectText, exitCodeOf } from "../platform/exitStatus.ts";
import { shell } from "../platform/fileCommand.ts";
import { Networks } from "../platform/network.ts";
import { Platform, startRetries } from "../platform/platform.ts";
import type { Launch, LaunchOf } from "../platform/platform.ts";
import { RulesRefused } from "../platform/rules.ts";
import type { FileProfileInput, ProfileInput } from "../platform/rules.ts";
import type { Host } from "../sandbox/runtime.ts";
import {
  appArmorRestriction,
  blockedBubblewrap,
  missingBubblewrap,
  singleExecutable,
} from "./availability.ts";
import { bwrap, launch } from "./launch.ts";
import { coverMode, standInMode } from "./placeholders.ts";
import {
  readRecord,
  recordedRoots,
  removeRecord,
  stateFolder,
  writeRecord,
  writtenStateFolder,
} from "./record.ts";
import {
  portsSocketInside,
  relayFailure,
  socketInside,
  throughRelay,
} from "./relay.ts";
import { answerStart, awaitStart, canStartAgain, infoFd } from "./start.ts";
import { watchFolder } from "./watch.ts";

export const name = "bubblewrap";

const encoder = new TextEncoder();

const socketPathLimit = 107;

const refuseSpecial =
  'if [ -e "$1" ] && [ ! -f "$1" ] && [ ! -d "$1" ]; then echo "not a regular file" >&2; exit 1; fi';

const hostPath = Config.String("PATH").pipe(
  Config.withDefault(""),
  Effect.orElseSucceed(() => "")
);

const launchCommand = Effect.fnUntraced(function* launchShell(
  rules: ProfileInput,
  command: string,
  surroundings: Parameters<LaunchOf<string>>[1]
) {
  const path = yield* Path.Path;
  const { network, pinned, writeDenied } = rules;
  const relay = Networks.$is("Proxy")(network) ? network.relay : undefined;

  return yield* launch({
    extra:
      relay === undefined
        ? []
        : [
            [relay.socket, socketInside],
            ...Option.toArray(relay.portsSocket).map((socket) => [
              socket,
              portsSocketInside,
            ]),
          ].flatMap((bind) => ["--ro-bind", ...bind]),
    plan: {
      ...rules,
      everything: true,
      hostPath: yield* hostPath,
      otherSandboxes: yield* recordedRoots,
      readable: [
        ...writeDenied.except.map((own) => path.dirname(own)),
        ...pinned,
      ],
    },
    script: (guard, started) =>
      relay === undefined
        ? [`${guard}\n${started}\nexec /bin/sh -c "$1"`, "sh", command]
        : throughRelay(
            guard,
            started,
            command,
            Option.isSome(relay.portsSocket),
            Networks.$is("Proxy")(network) && network.localBinding
              ? relay.bridgePorts()
              : []
          ),
    surroundings,
  });
});

const launchFileCommand = Effect.fnUntraced(function* launchArgv(
  rules: FileProfileInput,
  command: readonly string[],
  surroundings: Parameters<LaunchOf<string>>[1]
) {
  const path = yield* Path.Path;
  const readable = rules.readable ?? [];

  const folders = Arr.dedupe(
    rules.folders.map((folder) =>
      rules.pinned.includes(folder) ? folder : path.dirname(folder)
    )
  );

  return yield* launch({
    plan: {
      ...rules,
      allowWrite: [],
      everything: false,
      hostPath: "",
      otherSandboxes: readable.length === 0 ? [] : yield* recordedRoots,
      readable,
      sockets: [],
      writable: folders,
      writeDenied: rules.writeDenied ?? {
        except: [],
        paths: [],
        patterns: [],
        roots: readable,
      },
    },
    script: (guard, started) => [
      `${guard}\n${started}\nexec "$@"`,
      "sh",
      ...command,
    ],
    surroundings,
  });
});

const Info = Schema.fromJsonString(
  Schema.Struct({ "child-pid": Schema.Number })
);

const isGone = Effect.fnUntraced(function* isGoneOrZombie(pid: number) {
  const fs = yield* FileSystem.FileSystem;

  return yield* fs.readFileString(`/proc/${pid}/stat`).pipe(
    Effect.map((stat) => stat.slice(stat.lastIndexOf(")")).startsWith(") Z")),
    Effect.orElseSucceed(() => true)
  );
});

const groupOf = Effect.fnUntraced(function* groupOnceStarted(
  handle: ChildProcessHandle
) {
  const services = yield* Effect.context<FileSystem.FileSystem>();

  yield* awaitStart(handle);

  return yield* collectText(handle.getOutputFd(infoFd)).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Info)),
    Effect.map(({ "child-pid": id }) => ({
      ended: isGone(id).pipe(
        Effect.repeat({
          schedule: Schedule.spaced("1 millis"),
          until: (gone) => gone,
        }),
        Effect.asVoid,
        Effect.provide(services)
      ),
      id,
    })),
    Effect.option
  );
});

const createAllowedFolders = Effect.fnUntraced(function* createMissing(
  folders: readonly string[]
) {
  const fs = yield* FileSystem.FileSystem;

  yield* Effect.forEach(
    folders,
    (folder) =>
      fs
        .makeDirectory(folder, { recursive: true })
        .pipe(Effect.when(Effect.map(fs.exists(folder), (there) => !there))),
    { discard: true }
  );
});

const nowhere = { cwd: "/", env: {} };

const tryCommand = Effect.fnUntraced(function* runOnce(prepared: Launch) {
  const [program, ...args] = prepared.argv;

  const handle = yield* ChildProcess.make(program, args, {
    ...prepared.options,
    extendEnv: false,
    stdin: "ignore",
  });

  const { exitCode, stderr } = yield* Effect.all(
    {
      answered: answerStart(handle),
      exitCode: handle.exitStatus.pipe(Effect.map(exitCodeOf)),
      stderr: collectText(handle.stderr),
    },
    { concurrency: "unbounded" }
  );

  if (exitCode !== 0) {
    yield* Effect.fail(blockedBubblewrap(stderr, yield* appArmorRestriction));
  }
});

const tryBubblewrap = launchFileCommand(
  { folders: [], pinned: [], unreadable: [], waypoints: [] },
  ["/bin/sh", "-c", ":"],
  nowhere
).pipe(Effect.flatMap(tryCommand), Effect.scoped);

const tryRules = (rules: ProfileInput) =>
  launchCommand(rules, "true", nowhere).pipe(
    Effect.flatMap(tryCommand),
    Effect.scoped
  );

const createNestedFolders = Effect.fnUntraced(function* createAsCommand({
  allowWrite,
  unreadable,
  waypoints,
  writable,
  writeDenied,
}: ProfileInput) {
  const fs = yield* FileSystem.FileSystem;

  const missing = yield* pipe(
    writeDenied.roots,
    Effect.filter((folder) => Effect.map(fs.exists(folder), (there) => !there))
  );

  if (missing.length > 0) {
    const folders = [...writable, ...allowWrite];

    yield* launchFileCommand(
      { pinned: folders, folders, unreadable, waypoints, writeDenied },
      ["/bin/sh", "-c", 'mkdir -p -- "$@"; exit 0', "sh", ...missing],
      nowhere
    ).pipe(Effect.flatMap(tryCommand), Effect.scoped);
  }
});

const socketInState = Effect.gen(function* createSocketPath() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const folder = yield* fs.makeTempDirectoryScoped({
    directory: yield* stateFolder,
    prefix: "proxy-",
  });

  const socket = path.join(folder, "socket");
  const { length } = encoder.encode(socket);

  if (length > socketPathLimit) {
    return yield* new RulesRefused({
      message: `bubblewrap: the proxy cannot listen on ${JSON.stringify(socket)}: the path has ${length} bytes, and Linux allows ${socketPathLimit} for a unix socket. Set XDG_STATE_HOME to a shorter path`,
    });
  }

  return socket;
});

const publishInState = Effect.gen(function* publish() {
  const socket = yield* socketInState;

  const { hostPortOf } = yield* publishThroughRelays(
    Listeners.Unix({ path: socket })
  );

  return { hostPortOf, socket: Option.some(socket) };
});

const isSingleExecutable = () => process.getBuiltinModule("node:sea")?.isSea();

export const layer = Layer.effect(
  Platform,
  Effect.gen(function* bubblewrapPlatform() {
    const fs = yield* FileSystem.FileSystem;

    const services = yield* Effect.context<Host>();

    const onHost = Effect.provide(Context.omit(Scope.Scope)(services));

    return Platform.of({
      birthTimeMovesBack: false,
      groupOf: (handle) => onHost(groupOf(handle)),
      check: Effect.gen(function* canRun() {
        if (isSingleExecutable()) {
          yield* Effect.fail(singleExecutable);
        }

        yield* fs
          .access(bwrap, { ok: true })
          .pipe(
            Effect.catchTag("PlatformError", () => onHost(missingBubblewrap))
          );

        yield* onHost(tryBubblewrap);
      }),
      command: (rules) => (command, surroundings) =>
        onHost(launchCommand(rules, command, surroundings)),
      fileCommand: (rules) => (command, surroundings) =>
        onHost(launchFileCommand(rules, command, surroundings)),
      fileTools: {
        copy: {
          command: "cp -a --no-preserve=ownership --reflink=auto",
          modeOf: "stat -c %a",
          tidy: `find "$@" -mindepth 1 -type d -perm -${standInMode.toString(8)} ! -perm /77 -empty -delete`,
        },
        mkdir: (path) => [
          "/bin/sh",
          "-c",
          `mkdir -p -- "$1" || exit 1; [ "$(stat -c %a -- "$1")" != ${coverMode} ] || [ "$(stat -c %d -- "$1")" = "$(stat -c %d -- "$1/..")" ] || { echo "this path, or a path below it, is denied" >&2; exit 1; }`,
          "sh",
          path,
        ],
        read: (path) => shell(`${refuseSpecial}; exec cat -- "$1"`, [path]),
        rename: (from, to) => [
          "/bin/sh",
          "-c",
          'if [ "$1" = "$2" ]; then [ -e "$1" ] || [ -L "$1" ]; else exec mv -fT -- "$1" "$2"; fi',
          "sh",
          from,
          to,
        ],
        stat: ["stat", "-c", "0x%f %s", "--"],
        unlock: () => "true",
        write: (path, parent) =>
          shell(
            `${refuseSpecial}; { [ -d "$2" ] || mkdir -p -- "$2"; } && exec cat > "$1"`,
            [path, parent]
          ),
      },
      ignoresCase: false,
      refusesLinks: true,
      listener: onHost(socketInState).pipe(
        Effect.map((path) => Listeners.Unix({ path }))
      ),
      prepare: (rules) =>
        onHost(
          createAllowedFolders(rules.allowWrite).pipe(
            Effect.andThen(
              createNestedFolders(rules).pipe(
                Effect.andThen(tryRules(rules)),
                Effect.retry({
                  times: startRetries,
                  while: (error) =>
                    !Predicate.isTagged(error, "RulesRefused") &&
                    !error.message.includes(relayFailure),
                })
              )
            )
          )
        ),
      publish: () => onHost(publishInState),
      record: {
        isInFolder: false,
        read: (root) => onHost(readRecord(root)),
        remove: (root) => onHost(removeRecord(root)),
        write: (record) => onHost(writeRecord(record)),
      },
      stateFolders: onHost(Effect.all([writtenStateFolder])),
      variables: () => ({}),
      watch: (root, hooks) =>
        Stream.unwrap(
          onHost(
            Effect.gen(function* watchFromHost() {
              return yield* watchFolder(
                root,
                yield* hostPath,
                [yield* stateFolder],
                hooks
              );
            })
          )
        ),
      canStartAgain,
      name,
    });
  })
);
