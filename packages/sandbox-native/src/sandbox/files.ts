import type { SandboxFs, SandboxFsStat } from "@tanstack/ai-sandbox";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { shell } from "./file-command.ts";
import type { FileCommand } from "./file-command.ts";
import { OutsideWorkspace } from "./workspace.ts";
import type { makeWorkspacePaths } from "./workspace.ts";

export type WorkspacePaths = Effect.Success<
  ReturnType<typeof makeWorkspacePaths>
>;

export type Runner = <A, E>(
  effect: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner>,
  signal?: AbortSignal
) => Promise<A>;

class FileOperationFailed extends Data.TaggedError("FileOperationFailed")<{
  readonly operation: string;
  readonly path: string;
  readonly stderr: string;
}> {
  override get message() {
    return `seatbelt: ${this.operation} ${JSON.stringify(this.path)} failed: ${this.stderr.trim()}`;
  }
}

type FileResult = Effect.Success<ReturnType<FileCommand>>;

const renameScript = [
  'if [ -d "$2" ] && [ ! -L "$2" ]; then rmdir -- "$2" || exit 1; fi',
  'exec mv -fh -- "$1" "$2"',
].join("\n");

const writeScript = '{ [ -d "$2" ] || mkdir -p -- "$2"; } && exec cat > "$1"';

const withParent = (host: string) => [
  host,
  host.slice(0, host.lastIndexOf("/")),
];

const commands = {
  exists: (hosts: readonly string[]) => ["/bin/test", "-e", ...hosts],
  list: (hosts: readonly string[]) => [
    "/usr/bin/find",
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
  lstat: (hosts: readonly string[]) => [
    "/usr/bin/stat",
    "-f",
    "%HT%t%p%t%z",
    "--",
    ...hosts,
  ],
  mkdir: (hosts: readonly string[]) => ["/bin/mkdir", "-p", "--", ...hosts],
  read: (hosts: readonly string[]) => ["/bin/cat", "--", ...hosts],
  remove: (hosts: readonly string[]) => ["/bin/rm", "-rf", "--", ...hosts],
  rename: (hosts: readonly string[]) => shell(renameScript, hosts),
  write: (hosts: readonly string[]) =>
    shell(writeScript, hosts.flatMap(withParent)),
};

const statType = (kind: string) => {
  switch (kind) {
    case "Directory": {
      return "dir";
    }

    case "Regular File": {
      return "file";
    }

    case "Symbolic Link": {
      return "symlink";
    }

    default: {
      return "other";
    }
  }
};

const decoder = new TextDecoder();
const encoder = new TextEncoder();

const toStat = (output: string) => {
  const [kind = "", mode = "0", size = "0"] = output.trim().split("\t");
  const type = statType(kind);
  const bits = Number.parseInt(mode, 8);

  return (
    type === "file"
      ? { mode: bits, size: Number(size), type }
      : { mode: bits, type }
  ) satisfies SandboxFsStat;
};

const missing = ({ stderr }: FileResult) =>
  stderr.includes("No such file or directory");

const failure = (operation: string, path: string, result: FileResult) =>
  result.stderr.includes("Operation not permitted")
    ? new OutsideWorkspace({ path })
    : new FileOperationFailed({ operation, path, stderr: result.stderr });

const succeeded =
  (operation: keyof typeof commands, path: string) => (result: FileResult) =>
    Effect.gen(function* checkExit() {
      if (result.exitCode !== 0) {
        return yield* Effect.fail(failure(operation, path, result));
      }

      return result;
    });

export const requireExisting =
  (file: FileCommand, path: string) => (host: string) =>
    file(commands.exists([host])).pipe(
      Effect.flatMap(({ exitCode }) =>
        exitCode === 0
          ? Effect.succeed(host)
          : Effect.fail(
              new FileOperationFailed({
                operation: "watch",
                stderr: "No such file or directory",
                path,
              })
            )
      )
    );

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

export const makeSandboxFs = (
  { toHost }: WorkspacePaths,
  file: FileCommand,
  run: Runner
) => {
  const operate = (
    operation: keyof typeof commands,
    paths: readonly string[],
    input?: Uint8Array
  ) =>
    Effect.gen(function* operateOnHost() {
      const hosts = yield* Effect.all(paths.map(toHost));
      const result = yield* file(commands[operation](hosts), input);

      return yield* succeeded(
        operation,
        paths.join(" -> ")
      )(result).pipe(Effect.map(({ stdout }) => ({ hosts, stdout })));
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
          const { exitCode } = yield* file(commands.exists([host]));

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
        Effect.flatMap(
          Effect.flatMap(toHost(path), (host) => file(commands.lstat([host]))),
          (result) =>
            result.exitCode !== 0 && missing(result)
              ? Effect.succeed(undefined)
              : succeeded(
                  "lstat",
                  path
                )(result).pipe(
                  Effect.map(({ stdout }) => toStat(decoder.decode(stdout)))
                )
        ),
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
          data instanceof Uint8Array ? data : encoder.encode(data)
        ),
        options?.signal
      );
    },
  } satisfies SandboxFs;
};
