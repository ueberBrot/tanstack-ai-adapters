import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import type { ChildProcessHandle } from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { collectText, exitCodeOf } from "../platform/exitStatus.ts";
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
import { coverMode } from "./placeholders.ts";
import {
  readRecord,
  recordedRoots,
  removeRecord,
  stateFolder,
  writeRecord,
} from "./record.ts";
import { relayFailure, socketInside, throughRelay } from "./relay.ts";
import { answerStart, awaitStart, canStartAgain, infoFd } from "./start.ts";
import { watchFolder } from "./watch.ts";

export const name = "bubblewrap";

const encoder = new TextEncoder();

const socketPathLimit = 107;

const hostPath = Config.String("PATH").pipe(
  Config.withDefault(""),
  Effect.orElseSucceed(() => "")
);

const identityOf = ({ birthtime, dev, ino }: FileSystem.File.Info) => {
  const born = Option.match(birthtime, {
    onNone: () => 0,
    onSome: (time) => time.getTime(),
  });

  return ino.pipe(Option.map((inode) => [dev, inode, born].join(":")));
};

const launchCommand = Effect.fnUntraced(function* launchShell(
  rules: ProfileInput,
  command: string,
  surroundings: Parameters<LaunchOf<string>>[1]
) {
  const path = yield* Path.Path;
  const { allowWrite, network, pinned, unreadable } = rules;
  const relay = network._tag === "Proxy" ? network.relay : undefined;

  return yield* launch({
    extra: relay === undefined ? [] : ["--ro-bind", relay.socket, socketInside],
    plan: {
      ...rules,
      everything: true,
      hostPath: yield* hostPath,
      otherSandboxes: allowWrite.length === 0 ? [] : yield* recordedRoots,
      readable: [
        ...rules.writeDenied.except.map((own) => path.dirname(own)),
        ...pinned,
      ],
      unreadable: [...unreadable, yield* stateFolder],
    },
    script: (guard, started) =>
      relay === undefined
        ? [`${guard}\n${started}\nexec /bin/sh -c "$1"`, "sh", command]
        : throughRelay(
            guard,
            started,
            command,
            network._tag === "Proxy" && network.localBinding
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
      otherSandboxes: [],
      readable: [],
      sockets: [],
      writable: folders,
      writeDenied: rules.writeDenied ?? {
        except: [],
        paths: [],
        patterns: [],
        roots: [],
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

const groupOf = Effect.fnUntraced(function* groupOnceStarted(
  handle: ChildProcessHandle
) {
  yield* awaitStart(handle);

  return yield* collectText(handle.getOutputFd(infoFd)).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Info)),
    Effect.map((info) => info["child-pid"]),
    Effect.option
  );
});

const makeAllowedFolders = Effect.fnUntraced(function* makeMissing(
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

const tryCommand = Effect.fnUntraced(function* runOnce({
  argv: [program, ...args],
  options,
}: Launch) {
  const handle = yield* ChildProcess.make(program, args, {
    ...options,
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
  { folders: [], linkFree: [], pinned: [], unreadable: [] },
  ["/bin/sh", "-c", ":"],
  nowhere
).pipe(Effect.flatMap(tryCommand), Effect.scoped);

const tryRules = (rules: ProfileInput) =>
  launchCommand(rules, "true", nowhere).pipe(
    Effect.flatMap(tryCommand),
    Effect.scoped
  );

const isSingleExecutable = () => process.getBuiltinModule("node:sea")?.isSea();

export const layer = Layer.effect(
  Platform,
  Effect.gen(function* bubblewrapPlatform() {
    const fs = yield* FileSystem.FileSystem;

    const services = yield* Effect.context<Host>();

    const onHost = Effect.provide(Context.omit(Scope.Scope)(services));

    return Platform.of({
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
        mkdir: (path) => [
          "/bin/sh",
          "-c",
          `mkdir -p -- "$1" || exit 1; [ "$(stat -c %a -- "$1")" != ${coverMode} ] || [ "$(stat -c %d -- "$1")" = "$(stat -c %d -- "$1/..")" ] || { echo "this path, or a path below it, is denied" >&2; exit 1; }`,
          "sh",
          path,
        ],
        rename: (from, to) => [
          "/bin/sh",
          "-c",
          'if [ "$1" = "$2" ]; then [ -e "$1" ] || [ -L "$1" ]; else exec mv -fT -- "$1" "$2"; fi',
          "sh",
          from,
          to,
        ],
        stat: ["stat", "-c", "0x%f %s", "--"],
      },
      ignoresCase: false,
      listener: onHost(
        Effect.gen(function* socketInState() {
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

          return { _tag: "Unix", path: socket } as const;
        })
      ),
      prepare: (rules) =>
        onHost(
          makeAllowedFolders(rules.allowWrite).pipe(
            Effect.andThen(
              Effect.retry(tryRules(rules), {
                times: startRetries,
                while: ({ message }) => !message.includes(relayFailure),
              })
            )
          )
        ),
      record: {
        read: (root) => onHost(readRecord(root)),
        remove: (root) => onHost(removeRecord(root)),
        write: (record) => onHost(writeRecord(record)),
      },
      variables: () => ({}),
      watch: (root, onReady) =>
        Stream.unwrap(
          onHost(
            Effect.gen(function* watchFromHost() {
              return yield* watchFolder(
                root,
                yield* hostPath,
                [yield* stateFolder],
                onReady
              );
            })
          )
        ),
      canStartAgain,
      groupOf,
      identityOf,
      name,
    });
  })
);
