import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { Platform } from "../platform/platform.ts";
import type { Launch, Surroundings } from "../platform/platform.ts";
import { missingSandboxExec, sandboxExec } from "./availability.ts";
import {
  certificateVariables,
  fileProfile,
  seatbeltProfile,
} from "./profile.ts";
import { readRecord, writeRecord } from "./record.ts";

export const name = "seatbelt";

export const underProfile =
  (profile: string) => (command: readonly string[], options: Surroundings) =>
    Effect.succeed<Launch>({
      argv: [sandboxExec, "-p", profile, ...command],
      options,
    });

export const layer = Layer.effect(
  Platform,
  Effect.gen(function* seatbeltPlatform() {
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const withSpawner = Effect.provideService(
      ChildProcessSpawner.ChildProcessSpawner,
      spawner
    );

    return Platform.of({
      canStartAgain: () => false,
      check: fs
        .access(sandboxExec, { ok: true })
        .pipe(Effect.mapError(missingSandboxExec)),
      command: (rules) => {
        const launchOf = underProfile(seatbeltProfile(rules));

        return (command, { cwd, env }) =>
          launchOf(["/bin/sh", "-c", command], {
            env: { ...certificateVariables(rules), ...env },
            cwd,
          });
      },
      fileCommand: (rules) => underProfile(fileProfile(rules)),
      fileTools: {
        mkdir: (path) => ["mkdir", "-p", "--", path],
        rename: (from, to) => [
          "perl",
          "-e",
          'rename $ARGV[0], $ARGV[1] or die "$!\\n"',
          "--",
          from,
          to,
        ],
        stat: ["stat", "-f", "0o%p %z", "--"],
      },
      groupOf: () => Effect.succeedNone,
      identityOf: ({ dev, ino }) =>
        ino.pipe(Option.map((inode) => `${dev}:${inode}`)),
      ignoresCase: true,
      listener: Effect.succeed({ _tag: "Tcp" }),
      prepare: () => Effect.void,
      record: {
        read: (root) => withSpawner(readRecord(root)),
        remove: () => Effect.void,
        write: (record) => withSpawner(writeRecord(record)),
      },
      watch: (root, onReady) => fs.watch(root, { recursive: true, onReady }),
      name,
    });
  })
);
