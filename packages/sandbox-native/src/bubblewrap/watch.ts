import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { collectText } from "../platform/exitStatus.ts";
import { startRetries } from "../platform/platform.ts";
import { RulesRefused } from "../platform/rules.ts";
import { launch } from "./launch.ts";
import { awaitStart, canStartAgain } from "./start.ts";

const watcher = `
const fs = require("node:fs");
const say = (line) => fs.writeSync(1, JSON.stringify(line) + "\\n");
fs.watch(process.argv[1], { recursive: true }, (type, name) => {
  if (name !== null) say([type, name]);
});
say([]);
process.on("uncaughtException", (error) => {
  if (!["EACCES", "ELOOP", "ENOTDIR"].includes(error.code)) throw error;
});
`;

const Line = Schema.fromJsonString(
  Schema.Union([Schema.Tuple([]), Schema.Tuple([Schema.String, Schema.String])])
);

const decodeLine = Schema.decodeUnknownResult(Line);

const startWatcher = Effect.fnUntraced(function* startInBubblewrap(
  root: string,
  hostPath: string,
  hidden: readonly string[]
) {
  const {
    argv: [program, ...args],
    options,
  } = yield* launch({
    plan: {
      hostPath,
      allowWrite: [],
      everything: true,
      linkFree: [],
      otherSandboxes: [],
      readable: [root],
      sockets: [],
      unreadable: hidden,
      writable: [],
      writeDenied: { except: [], paths: [], patterns: [], roots: [] },
    },
    script: (guard, started) => [
      `${guard}\n${started}\nexec "$@"`,
      "sh",
      process.execPath,
      "-e",
      watcher,
      root,
    ],
    surroundings: {
      cwd: "/",
      env: { BUN_BE_BUN: "1", ELECTRON_RUN_AS_NODE: "1" },
    },
  });

  const handle = yield* ChildProcess.make(program, args, {
    ...options,
    extendEnv: false,
    stdin: "ignore",
  });

  yield* awaitStart(handle);

  return handle;
});

export const watchFolder = Effect.fnUntraced(function* watchInBubblewrap(
  root: string,
  hostPath: string,
  hidden: readonly string[],
  onReady: () => void
) {
  const handle = yield* Effect.retry(startWatcher(root, hostPath, hidden), {
    times: startRetries,
    while: canStartAgain,
  });

  const ended = collectText(handle.stderr).pipe(
    Effect.flatMap((stderr) =>
      Effect.fail(
        new RulesRefused({
          message: `bubblewrap: cannot watch ${JSON.stringify(root)}: ${stderr.trim()}`,
        })
      )
    )
  );

  return handle.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.filterMap((text) =>
      Result.flatMap(decodeLine(text), ([type, path]) => {
        if (path === undefined) {
          onReady();

          return Result.failVoid;
        }

        return Result.succeed<FileSystem.WatchEvent>({
          _tag: type === "change" ? "Update" : "Create",
          path,
        });
      })
    ),
    Stream.concat(Stream.fromEffect(ended))
  );
});
