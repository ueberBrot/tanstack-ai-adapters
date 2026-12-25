import type { SandboxFs, SandboxFsStat } from "@tanstack/ai-sandbox";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import { pipe } from "effect/Function";
import * as Match from "effect/Match";
import type * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";

import { shell } from "../platform/fileCommand.ts";
import type { FileCommand } from "../platform/fileCommand.ts";
import { Platform } from "../platform/platform.ts";
import type { WorkspacePaths } from "./workspacePaths.ts";

export type FileServices =
  | ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | Platform;

export type Runner = <A, E>(
  effect: Effect.Effect<A, E, FileServices>,
  signal?: AbortSignal
) => Promise<A>;

class FileOperationFailed extends Data.TaggedError("FileOperationFailed")<{
  readonly operation: string;
  readonly path: string;
  readonly provider: string;
  readonly stderr: string;
}> {
  override get message() {
    return `${this.provider}: ${this.operation} ${JSON.stringify(this.path)} failed: ${this.stderr.trim()}`;
  }
}

type FileTools = Platform["Service"]["fileTools"];

type FileResult = Effect.Success<ReturnType<FileCommand>>;

const refuseSpecial =
  'if [ -e "$1" ] && [ ! -f "$1" ] && [ ! -d "$1" ]; then echo "not a regular file" >&2; exit 1; fi';

const readScript = `${refuseSpecial}; exec cat -- "$1"`;

const writeScript = `${refuseSpecial}; { [ -d "$2" ] || mkdir -p -- "$2"; } && exec cat > "$1"`;

const withParent = (host: string) => [
  host,
  host.slice(0, host.lastIndexOf("/")),
];

const existsCommand = (hosts: readonly string[]) => ["test", "-e", ...hosts];

const commandsOf = ({ mkdir, rename, stat }: FileTools) => ({
  exists: existsCommand,
  list: (hosts: readonly string[]) => [
    "find",
    ...hosts.map((host) => `${host}/`),
    "-mindepth",
    "1",
    "-maxdepth",
    "1",
    "(",
    "-type",
    "d",
    "-print0",
    "-print0",
    ")",
    "-o",
    "-print0",
  ],
  lstat: (hosts: readonly string[]) => [...stat, ...hosts],
  mkdir: ([host = ""]: readonly string[]) => mkdir(host),
  read: (hosts: readonly string[]) => shell(readScript, hosts),
  remove: (hosts: readonly string[]) => ["rm", "-rf", "--", ...hosts],
  rename: ([from = "", to = ""]: readonly string[]) => rename(from, to),
  write: (hosts: readonly string[]) =>
    shell(writeScript, hosts.flatMap(withParent)),
});

type Operation = keyof ReturnType<typeof commandsOf>;

export interface FileCommands {
  readonly read: FileCommand;
  readonly write: FileCommand;
}

const onlyRead = new Set<Operation>(["exists", "list", "lstat", "read"]);

const actOnLinks = new Set<Operation>(["lstat", "remove", "rename"]);

const statType = (mode: number) =>
  Match.value(mode - (mode % 0o1_0000)).pipe(
    Match.when(0o4_0000, () => "dir" as const),
    Match.when(0o10_0000, () => "file" as const),
    Match.when(0o12_0000, () => "symlink" as const),
    Match.orElse(() => "other" as const)
  );

const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
const encoder = new TextEncoder();

const toStat = (output: string) => {
  const [mode = "0", size = "0"] = output.trim().split(" ");
  const bits = Number(mode);
  const type = statType(bits);

  return (
    type === "file"
      ? { mode: bits, size: Number(size), type }
      : { mode: bits, type }
  ) satisfies SandboxFsStat;
};

export const requireExisting = (file: FileCommand, path: string) =>
  Effect.fnUntraced(function* existing(host: string) {
    const { exitCode } = yield* file(existsCommand([host]));

    if (exitCode !== 0) {
      return yield* new FileOperationFailed({
        operation: "watch",
        provider: (yield* Platform).name,
        stderr: "No such file or directory",
        path,
      });
    }

    return host;
  });

const entriesOf = (base: string, host: string, output: Uint8Array) => {
  const names = decoder
    .decode(output)
    .split("\0")
    .slice(0, -1)
    .map((printed) => printed.slice(host.length + 1));

  const entry = (name: string, type: "dir" | "file") => ({
    name,
    type,
    path: `${base}/${name}`,
  });

  return names.flatMap((name, at) => {
    if (names[at - 1] === name) {
      return [];
    }

    return [entry(name, names[at + 1] === name ? "dir" : "file")];
  });
};

export const createSandboxFs = (
  { follow, followToEntry, toHost }: WorkspacePaths,
  file: FileCommands,
  fileTools: Platform["Service"]["fileTools"],
  run: Runner
) => {
  const commands = commandsOf(fileTools);

  const failWith = Effect.fnUntraced(function* failOperation(
    operation: Operation,
    paths: readonly string[],
    stderr: string
  ) {
    return yield* new FileOperationFailed({
      path: paths.join(" -> "),
      provider: (yield* Platform).name,
      operation,
      stderr,
    });
  });

  const failed = Effect.fnUntraced(function* fail(
    operation: Operation,
    paths: readonly string[],
    { stderr }: FileResult
  ) {
    const followed = actOnLinks.has(operation) ? followToEntry : follow;

    yield* Effect.forEach(paths, followed, { discard: true }).pipe(
      Effect.catchTag("PlatformError", () => Effect.void)
    );

    return yield* failWith(operation, paths, stderr);
  });

  const succeeded =
    (operation: Operation, paths: readonly string[]) => (result: FileResult) =>
      result.exitCode === 0
        ? Effect.succeed(result)
        : failed(operation, paths, result);

  const operate = Effect.fnUntraced(function* operateOnHost(
    operation: Operation,
    paths: readonly string[],
    input?: Uint8Array
  ) {
    const hosts = yield* pipe(paths, Effect.forEach(toHost));
    const start = onlyRead.has(operation) ? file.read : file.write;

    const result = yield* start(commands[operation](hosts), input).pipe(
      Effect.catchTag("OutputTooLarge", ({ message }) =>
        failWith(operation, paths, message)
      )
    );

    const { stdout } = yield* succeeded(operation, paths)(result);

    return { hosts, stdout };
  });

  const bytes = async (path: string, signal?: AbortSignal) =>
    await run(
      operate("read", [path]).pipe(Effect.map(({ stdout }) => stdout)),
      signal
    );

  return {
    exists: async (path, options) =>
      await run(
        Effect.gen(function* exists() {
          const host = yield* toHost(path);
          const { exitCode } = yield* file.read(commands.exists([host]));

          return exitCode === 0;
        }).pipe(
          Effect.catchTag("OutsideWorkspace", () => Effect.succeed(false))
        ),
        options?.signal
      ),
    list: async (path, options) =>
      await run(
        operate("list", [path]).pipe(
          Effect.map(({ hosts: [host = ""], stdout }) =>
            entriesOf(path.replace(/\/$/u, ""), host, stdout)
          )
        ),
        options?.signal
      ),
    lstat: async (path, options) =>
      await run(
        Effect.gen(function* lstat() {
          const host = yield* toHost(path);
          const result = yield* file.read(commands.lstat([host]));

          return result.stderr.endsWith(": No such file or directory\n")
            ? undefined
            : toStat(
                decoder.decode(
                  (yield* succeeded("lstat", [path])(result)).stdout
                )
              );
        }),
        options?.signal
      ),
    mkdir: async (path, options) => {
      await run(operate("mkdir", [path]), options?.signal);
    },
    read: async (path, options) =>
      decoder.decode(await bytes(path, options?.signal)),
    readBytes: async (path, options) => await bytes(path, options?.signal),
    remove: async (path, options) => {
      await run(operate("remove", [path]), options?.signal);
    },
    rename: async (from, to, options) => {
      await run(operate("rename", [from, to]), options?.signal);
    },
    write: async (path, data, options) => {
      await run(
        operate(
          "write",
          [path],
          Predicate.isUint8Array(data) ? data : encoder.encode(data)
        ),
        options?.signal
      );
    },
  } satisfies SandboxFs;
};
