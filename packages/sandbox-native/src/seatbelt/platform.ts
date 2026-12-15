import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { Platform } from "../sandbox/platform.ts";
import type { Argv } from "../sandbox/platform.ts";
import { missingSandboxExec, sandboxExec } from "./availability.ts";
import { fileProfile, seatbeltProfile } from "./profile.ts";
import { readRecord, writeRecord } from "./record.ts";

export const name = "seatbelt";

export const underProfile = (profile: string) => (command: readonly string[]) =>
  Effect.succeed<Argv>([sandboxExec, "-p", profile, ...command]);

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
      check: fs
        .access(sandboxExec, { ok: true })
        .pipe(Effect.mapError(missingSandboxExec)),
      command: (rules) => {
        const argvOf = underProfile(seatbeltProfile(rules));

        return (command) => argvOf(["/bin/sh", "-c", command]);
      },
      fileCommand: (rules) => underProfile(fileProfile(rules)),
      record: {
        read: (root) => withSpawner(readRecord(root)),
        write: (record) => withSpawner(writeRecord(record)),
      },
      name,
    });
  })
);
