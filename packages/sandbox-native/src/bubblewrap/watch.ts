import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { collectText } from "../platform/exitStatus.ts";
import { startRetries } from "../platform/platform.ts";
import type { Launch, WatchHooks } from "../platform/platform.ts";
import { RulesRefused } from "../platform/rules.ts";
import { launch } from "./launch.ts";
import { awaitStart, canStartAgain } from "./start.ts";
import { keptOpen, watcher } from "./watcher/watcher.ts";

const Line = Schema.fromJsonString(
  Schema.Union([Schema.Tuple([]), Schema.Tuple([Schema.String, Schema.String])])
);

const decodeLine = Schema.decodeUnknownResult(Line);

const Events = Data.taggedEnum<FileSystem.WatchEvent>();

const startWatcher = Effect.fnUntraced(function* startInBubblewrap(
  root: string,
  hostPath: string,
  hidden: readonly string[]
) {
  const prepared: Launch = yield* launch({
    plan: {
      hostPath,
      allowWrite: [],
      everything: true,
      otherSandboxes: [],
      readable: [root],
      sockets: [],
      unreadable: hidden,
      waypoints: [],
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
      String(keptOpen),
    ],
    surroundings: {
      cwd: "/",
      env: { BUN_BE_BUN: "1", ELECTRON_RUN_AS_NODE: "1" },
    },
  });

  const [program, ...args] = prepared.argv;

  const handle = yield* ChildProcess.make(program, args, {
    ...prepared.options,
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
  { onEnd, onReady }: WatchHooks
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

        return Result.succeed(
          type === "change" ? Events.Update({ path }) : Events.Create({ path })
        );
      })
    ),
    Stream.concat(Stream.fromEffect(Effect.andThen(onEnd, ended)))
  );
});
