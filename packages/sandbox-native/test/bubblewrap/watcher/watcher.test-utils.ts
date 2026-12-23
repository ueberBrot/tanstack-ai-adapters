import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { keptOpen, watcher } from "../../../src/bubblewrap/watcher.ts";
import { isLinux } from "../../platform.test-utils.ts";
import { hostWithCommands } from "../../sandbox.test-utils.ts";

const decodeLine = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(Schema.String))
);

export const ready = "ready";

export const watchWith = Effect.fnUntraced(function* startWatcher(
  [program, ...args]: readonly [string, ...string[]],
  folder: string,
  kept = keptOpen
) {
  const lines = yield* Queue.unbounded<readonly string[], Cause.Done>();

  const handle = yield* ChildProcess.make(
    program,
    [...args, "-e", watcher, folder, String(kept)],
    { stdin: "ignore" }
  );

  yield* handle.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.map((line) => decodeLine(line)),
    Stream.orDie,
    Stream.runIntoQueue(lines),
    Effect.forkScoped
  );

  const events: string[] = [];
  const entries: (string | undefined)[] = [];

  const until = Effect.fnUntraced(function* untilReported(
    ...expected: readonly string[]
  ) {
    const missing = new Set(expected);
    const seen: string[] = [];

    const tellMissing = Effect.suspend(() =>
      Effect.logError("no report of", [...missing], "after", events.slice(-20))
    );

    while (missing.size > 0) {
      const [type, path = ready, entry] = yield* Queue.take(lines).pipe(
        Effect.onInterrupt(() => tellMissing)
      );

      events.push([type, path].join(" "));

      entries.push(entry);

      seen.push(path);

      missing.delete(path);
    }

    return seen;
  });

  return {
    error: Stream.mkString(Stream.decodeText(handle.stderr)),
    exitCode: handle.exitCode,
    pid: handle.pid,
    events,
    entries,
    until,
  };
});

export const run = (script: string, folder: string) =>
  ChildProcessSpawner.ChildProcessSpawner.use((spawner) =>
    spawner.lines(
      ChildProcess.make("/bin/sh", ["-c", script, "sh", folder], {
        stdin: "ignore",
      })
    )
  );

export const readableAtEnd = (folder: string) =>
  Effect.addFinalizer(() => Effect.ignore(run('chmod -R u+rwx "$1"', folder)));

export const inotifyLimits = (limit: string, value: number, command: string) =>
  [
    "sudo",
    "-n",
    "unshare",
    "--user",
    "--map-root-user",
    "/bin/sh",
    "-c",
    `echo ${value} > /proc/sys/user/${limit} && exec timeout 4 "$0" "$@"`,
    command,
  ] as const;

const succeeds = async (
  ...[program, ...args]: readonly [string, ...string[]]
) =>
  isLinux &&
  (await Effect.runPromise(
    ChildProcessSpawner.ChildProcessSpawner.pipe(
      Effect.flatMap((spawner) =>
        spawner.exitCode(ChildProcess.make(program, args))
      ),
      Effect.map((code) => code === 0),
      Effect.orElseSucceed(() => false),
      Effect.provide(hostWithCommands)
    )
  ));

export const canLimitInotify = await succeeds(
  "sudo",
  "-n",
  "unshare",
  "--user",
  "--map-root-user",
  "true"
);

export const canMountExt4 = await succeeds("sudo", "-n", "mkfs.ext4", "-V");

export const withoutBirthTimes = Effect.gen(function* mountExt4() {
  const fs = yield* FileSystem.FileSystem;
  const folder = yield* fs.makeTempDirectoryScoped();

  yield* Effect.acquireRelease(
    run(
      [
        'cd "$1" && truncate -s 4M image &&',
        "sudo -n mkfs.ext4 -F -q -I 128 -N 128 image &&",
        "mkdir mounted && sudo -n mount -o loop image mounted &&",
        'sudo -n chown "$(id -u)" mounted && mkdir mounted/watched',
      ].join(" "),
      folder
    ),
    () => Effect.ignore(run('sudo -n umount "$1/mounted"', folder))
  );

  return `${folder}/mounted/watched`;
});

export const fillInodes =
  'mkdir "$1/../fill" && i=0 && while touch "$1/../fill/$i" 2>/dev/null; do i=$((i + 1)); done';

export const runTest = <A, E>(
  program: Effect.Effect<
    A,
    E,
    | ChildProcessSpawner.ChildProcessSpawner
    | FileSystem.FileSystem
    | Scope.Scope
  >
) => program.pipe(Effect.scoped, Effect.provide(hostWithCommands));

const requireFs = 'const fs = require("node:fs");';

const hideWatchList = (code: string, log: string, passing: number) =>
  [
    requireFs,
    "const read = fs.readFileSync;",
    `let passing = ${passing};`,
    "fs.readFileSync = (path, ...rest) => {",
    '  if (String(path).startsWith("/proc/self/fdinfo/") && passing-- <= 0) {',
    `    fs.appendFileSync(${JSON.stringify(log)}, "refused\\n");`,
    `    throw Object.assign(new Error("refused"), { code: ${JSON.stringify(code)} });`,
    "  }",
    "  return read(path, ...rest);",
    "};",
  ].join("\n");

export const watchWithoutWatchList = Effect.fnUntraced(
  function* startWithoutWatchList(
    command: string,
    folder: string,
    code: string,
    passing: number
  ) {
    const fs = yield* FileSystem.FileSystem;
    const aside = yield* fs.makeTempDirectoryScoped();

    yield* fs.writeFileString(
      `${aside}/hide.cjs`,
      hideWatchList(code, `${aside}/refused`, passing)
    );

    const watching = yield* watchWith(
      [command, "-r", `${aside}/hide.cjs`],
      folder
    );

    const refused = fs.readFileString(`${aside}/refused`).pipe(
      Effect.map((text) => text.split("\n").filter(Boolean).length),
      Effect.orElseSucceed(() => 0)
    );

    return { ...watching, refused };
  }
);

const actAfterOpen = (act: string) =>
  [
    requireFs,
    "const open = fs.openSync;",
    "const watch = fs.watch;",
    "if (process.versions.bun) {",
    "  let sawRename = false;",
    "  fs.watch = (path, listener) => watch(path, (type, name) => {",
    '    if (type === "rename" && name === "x") {',
    "      if (sawRename) return;",
    "      sawRename = true;",
    "    }",
    "    listener(type, name);",
    "  });",
    "}",
    "let isDone = false;",
    "fs.openSync = (path, ...rest) => {",
    "  try {",
    "    return open(path, ...rest);",
    "  } finally {",
    '    if (!isDone && String(path).endsWith("/x")) {',
    "      isDone = true;",
    `      ${act}`,
    "    }",
    "  }",
    "};",
  ].join("\n");

const keepTimer = "const later = globalThis.setTimeout;";
const keepWrite = "const write = fs.writeSync;";
const replaceWrite = "fs.writeSync = (fd, line, ...rest) => {";

const inFolder =
  "const [, folder] = process.argv; const at = (name) => folder + '/' + name;";

const onKernel = (release: string) => [
  "{",
  "  const read = fs.readFileSync;",
  "  fs.readFileSync = (path, ...rest) =>",
  `    path === "/proc/sys/kernel/osrelease" ? "${release}" : read(path, ...rest);`,
  "}",
];

const slowTimers = [
  keepTimer,
  "globalThis.setTimeout = (run, delay) => later(run, Math.max(delay, 50));",
];

export const afterSlowTimers = 'sleep 0.2 && touch "$1/end"';

const atReport = (path: string, acts: readonly string[]) => [
  keepWrite,
  inFolder,
  `const acts = ${JSON.stringify(acts)};`,
  replaceWrite,
  "  const written = write(fd, line, ...rest);",
  `  if (fd === 1 && JSON.parse(line)[1] === ${JSON.stringify(path)}) eval(acts.shift());`,
  "  return written;",
  "};",
];

const actAtReport = (acts: readonly string[]) =>
  [
    requireFs,
    ...onKernel("6.13.0-test"),
    ...slowTimers,
    ...atReport("x", acts),
  ].join("\n");

const dropRepeats = (
  type: "change" | "rename",
  name: string,
  dropped = Number.MAX_SAFE_INTEGER,
  passed = 1
) => [
  "const watch = fs.watch;",
  "const dropIn = (listener, count = 0) => (type, name) => {",
  `  if (type === "${type}" && name === "${name}" && ++count > ${passed} && count <= ${passed} + ${dropped}) return;`,
  "  listener(type, name);",
  "};",
  "if (process.versions.bun) fs.watch = (path, listener) => watch(path, dropIn(listener));",
];

const withTimeInSteps = [
  ...onKernel("6.12.9-test"),
  "const look = fs.lstatSync;",
  "let step = 0n;",
  "fs.lstatSync = (...args) => {",
  "  const stats = look(...args);",
  '  if (String(args[0]).endsWith("/x")) {',
  "    if (stats.ctimeNs - step > 8_000_000n) step = stats.ctimeNs;",
  "    stats.ctimeNs = step;",
  "  }",
  "  return stats;",
  "};",
  ...dropRepeats("change", "x"),
];

const tellEntry = (path: string) =>
  [
    requireFs,
    keepWrite,
    `const path = ${JSON.stringify(path)};`,
    "const entry = () => {",
    "  try {",
    '    return fs.lstatSync(path).isDirectory() ? "folder" : fs.readFileSync(path, "utf8");',
    "  } catch {",
    '    return "";',
    "  }",
    "};",
    replaceWrite,
    "  const said = fd === 1 ? JSON.parse(line) : [];",
    "  return write(fd, said.length < 2 ? line : JSON.stringify([...said, entry()]) + '\\n', ...rest);",
    "};",
  ].join("\n");

const tellTimers = (measure: string) =>
  [
    requireFs,
    keepWrite,
    keepTimer,
    "let measured = 0;",
    "globalThis.setTimeout = (run, delay) => {",
    `  measured = ${measure};`,
    "  return later(run, delay);",
    "};",
    replaceWrite,
    "  const said = fd === 1 ? JSON.parse(line) : [];",
    "  return write(fd, said.length < 2 ? line : JSON.stringify([...said, String(measured)]) + '\\n', ...rest);",
    "};",
  ].join("\n");

const slowClock = "let now = 0; Date.now = () => (now += 1000);";

const actBeforeTimer = (act: string) =>
  [
    requireFs,
    inFolder,
    keepTimer,
    "let isDone = false;",
    "globalThis.setTimeout = (run, delay) => later(() => {",
    '  if (!isDone && fs.readdirSync(folder).includes("x")) {',
    "    isDone = true;",
    `    ${act}`,
    "  }",
    "  run();",
    "}, Math.max(delay, 50));",
  ].join("\n");

const watchPreloading = Effect.fnUntraced(function* startPreloading(
  command: string,
  folder: string,
  scripts: readonly string[],
  kept = keptOpen
) {
  const fs = yield* FileSystem.FileSystem;
  const aside = yield* fs.makeTempDirectoryScoped();

  const loaded = yield* Effect.all(
    scripts.map((script, at) => {
      const file = `${aside}/act-${at}.cjs`;

      return Effect.as(fs.writeFileString(file, script), ["-r", file]);
    })
  );

  return yield* watchWith([command, ...loaded.flat()], folder, kept);
});

export const watchTellingEntry = (
  command: string,
  folder: string,
  path: string
) => watchPreloading(command, folder, [tellEntry(path)]);

export const watchActingAtReports = (
  command: string,
  folder: string,
  acts: readonly string[],
  kept?: number
) => watchPreloading(command, folder, [actAtReport(acts)], kept);

export const watchWithTimeInSteps = (
  command: string,
  folder: string,
  acts: readonly string[]
) =>
  watchPreloading(command, folder, [
    [actAtReport(acts), ...withTimeInSteps].join("\n"),
  ]);

export const watchActingBeforeTimer = (
  command: string,
  folder: string,
  act: string
) => watchPreloading(command, folder, [actBeforeTimer(act)]);

export const watchTellingTimers = (
  command: string,
  folder: string,
  kept: number
) => watchPreloading(command, folder, [tellTimers("measured + 1")], kept);

export const watchTellingLongestTimer = (command: string, folder: string) =>
  watchPreloading(command, folder, [
    [slowClock, tellTimers("Math.max(measured, delay)")].join("\n"),
  ]);

export const watchDropping = (
  command: string,
  folder: string,
  repeats: readonly Parameters<typeof dropRepeats>[],
  act?: string,
  kept?: number
) =>
  watchPreloading(
    command,
    folder,
    [
      ...repeats.map((each) => [requireFs, ...dropRepeats(...each)].join("\n")),
      ...(act === undefined ? [] : [actBeforeTimer(act)]),
    ],
    kept
  );

export const watchDroppingActingAtReports = (
  command: string,
  folder: string,
  repeats: readonly Parameters<typeof dropRepeats>[],
  path: string,
  acts: readonly string[],
  act = "",
  kept?: number
) =>
  watchPreloading(
    command,
    folder,
    [
      ...repeats.map((each) => [requireFs, ...dropRepeats(...each)].join("\n")),
      [requireFs, ...atReport(path, acts)].join("\n"),
      actBeforeTimer(act),
    ],
    kept
  );

export const watchDroppingChangesActingAfterOpen = (
  command: string,
  folder: string,
  act: string,
  actLater: string
) =>
  watchPreloading(command, folder, [
    actAfterOpen(act),
    [requireFs, ...dropRepeats("change", "x")].join("\n"),
    actBeforeTimer(actLater),
  ]);

export const watchWithoutListActingBeforeTimer = (
  command: string,
  folder: string,
  act: string
) =>
  watchPreloading(command, folder, [
    hideWatchList("EACCES", "/dev/null", 0),
    actBeforeTimer(act),
  ]);

export const watchActingAfterOpen = (
  command: string,
  folder: string,
  act: string
) => watchPreloading(command, folder, [actAfterOpen(act)]);

export const lastFiles = [
  'cd "$1" && chmod -R u+rwx . &&',
  "find . -type d -exec sh -c 'for at; do touch \"$at/last\"; done' sh {} + &&",
  "find . -type d -printf '%P/last\\n'",
].join(" ");
