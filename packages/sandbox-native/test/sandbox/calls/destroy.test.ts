import { describe, expect, it } from "@effect/vitest";
import type { SandboxFs, SandboxHandle } from "@tanstack/ai-sandbox";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Record from "effect/Record";
import * as Stream from "effect/Stream";

import { isSupported, native } from "../../platform.test-utils.ts";
import {
  destroyWhenScopeCloses,
  isRunning,
  providerWith,
} from "../../sandbox.test-utils.ts";
import { runInBox, workspaceOf } from "../copies/copies.test-utils.ts";
import { endOf } from "./calls.test-utils.ts";

const calls = {
  exists: async (fs: SandboxFs, signal: AbortSignal) =>
    await fs.exists("file", { signal }),
  list: async (fs: SandboxFs, signal: AbortSignal) =>
    await fs.list(".", { signal }),
  lstat: async (fs: SandboxFs, signal: AbortSignal) =>
    await fs.lstat?.("file", { signal }),
  mkdir: async (fs: SandboxFs, signal: AbortSignal) => {
    await fs.mkdir("folder", { signal });
  },
  read: async (fs: SandboxFs, signal: AbortSignal) =>
    await fs.read("file", { signal }),
  readBytes: async (fs: SandboxFs, signal: AbortSignal) =>
    await fs.readBytes("file", { signal }),
  remove: async (fs: SandboxFs, signal: AbortSignal) => {
    await fs.remove("file", { signal });
  },
  rename: async (fs: SandboxFs, signal: AbortSignal) => {
    await fs.rename("file", "other", { signal });
  },
  watch: async (fs: SandboxFs) => await fs.watch?.(".", () => {}),
  write: async (fs: SandboxFs, signal: AbortSignal) => {
    await fs.write("file", "text", { signal });
  },
};

const names = Record.keys(calls);

const openingPipes = Effect.fnUntraced(function* openingPipes() {
  const started = yield* Queue.unbounded<number>();

  let pipe: string | undefined;

  const provider = providerWith((platform) => ({
    fileCommand: (rules) => (command, surroundings) =>
      platform.fileCommand(rules)(
        pipe === undefined ? command : ["/bin/cat", "--", pipe],
        surroundings
      ),
    groupOf: (handle) =>
      Effect.tap(platform.groupOf(handle), () =>
        Queue.offer(started, handle.pid)
      ),
  }));

  return {
    provider,
    started,
    openInstead: (path: string | undefined) => {
      pipe = path;
    },
  };
});

const destroyed = ({ id }: SandboxHandle) =>
  `${native.name}: sandbox ${id} was destroyed`;

describe.skipIf(!isSupported)("destroy()", () => {
  it.live(
    "ends every open sandbox.fs call, also one whose file a command swaps for a named pipe between the check and the open",
    Effect.fnUntraced(function* endsCalls() {
      const { openInstead, provider, started } = yield* openingPipes();

      const box: SandboxHandle = yield* destroyWhenScopeCloses(
        async () => await provider.create({})
      );

      yield* runInBox(box, "mkfifo pipe; echo text > file");

      yield* Queue.clear(started);

      openInstead(`${workspaceOf(box)}/pipe`);

      const open = yield* Effect.forkChild(
        Effect.forEach(
          names,
          (name) => endOf(async (signal) => await calls[name](box.fs, signal)),
          { concurrency: "unbounded" }
        )
      );

      const pids = yield* Queue.takeN(started, names.length);

      openInstead(undefined);

      yield* Effect.promise(async () => {
        await box.destroy();
      });

      const running = pids.filter(isRunning);
      const ends = Arr.zip(names, yield* Fiber.join(open));

      expect({ ends, running }).toStrictEqual({
        ends: names.map((name) => [name, destroyed(box)]),
        running: [],
      });
    })
  );

  it.live(
    "ends an fs.watch call whose watcher is not ready yet",
    Effect.fnUntraced(function* endsWatchCall() {
      const starting = yield* Deferred.make<boolean>();

      const provider = providerWith(() => ({
        watch: () =>
          Stream.fromEffectDrain(
            Effect.andThen(Deferred.succeed(starting, true), Effect.never)
          ),
      }));

      const box: SandboxHandle = yield* destroyWhenScopeCloses(
        async () => await provider.create({})
      );

      const open = yield* Effect.forkChild(
        endOf(async () => await calls.watch(box.fs))
      );

      yield* Deferred.await(starting);

      yield* Effect.promise(async () => {
        await box.destroy();
      });

      expect(yield* Fiber.join(open)).toBe(destroyed(box));
    })
  );
});
