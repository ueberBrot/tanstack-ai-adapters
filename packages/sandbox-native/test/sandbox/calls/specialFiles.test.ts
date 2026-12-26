import { describe, expect, it } from "@effect/vitest";
import type { SandboxFs } from "@tanstack/ai-sandbox";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";

import {
  isLinux,
  isSupported,
  native,
  nativeSandbox,
} from "../../platform.test-utils.ts";
import { destroyWhenScopeCloses } from "../../sandbox.test-utils.ts";
import { runInBox } from "../copies/copies.test-utils.ts";
import { endOf } from "./calls.test-utils.ts";

const calls = [
  {
    call: async (fs: SandboxFs, path: string, signal: AbortSignal) =>
      await fs.read(path, { signal }),
    name: "read()",
    operation: "read" as const,
  },
  {
    call: async (fs: SandboxFs, path: string, signal: AbortSignal) =>
      await fs.readBytes(path, { signal }),
    name: "readBytes()",
    operation: "read" as const,
  },
  {
    call: async (fs: SandboxFs, path: string, signal: AbortSignal) => {
      await fs.write(path, "text", { signal });
    },
    name: "write()",
    operation: "write" as const,
  },
];

describe.skipIf(!isSupported)(
  "a sandbox.fs call on a path that is no regular file",
  () => {
    it.live.each(calls)(
      "rejects in $name for a named pipe that a command made, and for a link to one",
      Effect.fnUntraced(function* refusesPipe({ call, operation }) {
        const box = yield* destroyWhenScopeCloses(
          async () => await nativeSandbox().create({})
        );

        yield* runInBox(box, "mkfifo pipe; ln -s pipe link");

        const ends = yield* Effect.forEach(
          ["pipe", "link"],
          (path) => endOf(async (signal) => await call(box.fs, path, signal)),
          { concurrency: "unbounded" }
        );

        expect(ends).toStrictEqual(
          ["pipe", "link"].map(
            (path) =>
              `${native.name}: ${operation} "${path}" failed: not a regular file`
          )
        );
      })
    );

    it.live.each(calls)(
      "rejects in $name for a link to a device, which lies outside the sandbox",
      Effect.fnUntraced(function* refusesDevice({ call }) {
        const box = yield* destroyWhenScopeCloses(
          async () => await nativeSandbox().create({})
        );

        yield* runInBox(box, "ln -s /dev/null device");

        expect(
          yield* endOf(async (signal) => await call(box.fs, "device", signal))
        ).toBe(
          `${native.name}: "device" is outside the sandbox workspace or on its deny list`
        );
      })
    );
  }
);

const swaps = {
  read: {
    command: `perl -e 'mkdir "ready"; while (1) { for ("text", "pipe") { link $_, "next"; rename "next", "file" } }'`,
    paths: Arr.replicate("file", 60),
  },
  write: {
    command: `perl -MPOSIX=mkfifo -e 'mkdir "ready"; while (1) { mkfifo "new$_/file", 0600 for 1 .. 10 }'`,
    paths: Arr.makeBy(10, (at) => `new${at + 1}/file`),
  },
};

const isRefused = (end: string) => end.endsWith("not a regular file");

const isStillOpen = (end: string) => end === "still open";

const moreRounds = 5;

const moveAwayNewFolders =
  'old=$(mktemp -d "$TMPDIR/old.XXXXXX") && for at in new*; do [ ! -d "$at" ] || mv "$at" "$old"; done';

describe.skipIf(isLinux || !isSupported)(
  "a sandbox.fs call that finds a named pipe only when it opens its file",
  () => {
    it.live.each(calls)(
      "never waits in $name",
      Effect.fnUntraced(function* settlesInSwap({ call, operation }) {
        const { command, paths } = swaps[operation];

        const box = yield* destroyWhenScopeCloses(
          async () => await nativeSandbox().create({})
        );

        yield* runInBox(box, "mkfifo pipe; echo text > text; cp text file");

        yield* Effect.promise(async () => await box.process.spawn(command));

        yield* runInBox(box, "until [ -d ready ]; do sleep 0.01; done");

        const round = runInBox(box, moveAwayNewFolders).pipe(
          Effect.andThen(
            Effect.forEach(
              paths,
              (path) =>
                endOf(async (signal) => await call(box.fs, path, signal)),
              { concurrency: 10 }
            )
          )
        );

        const ends = yield* Effect.repeat(round, {
          times: moreRounds,
          until: Arr.some(Predicate.or(isRefused, isStillOpen)),
        });

        expect({
          refused: ends.some(isRefused),
          stillOpen: ends.filter(isStillOpen),
        }).toStrictEqual({ refused: true, stillOpen: [] });
      })
    );
  }
);
