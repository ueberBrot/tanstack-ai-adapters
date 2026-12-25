import { describe, expect, it } from "@effect/vitest";
import type { SandboxFs } from "@tanstack/ai-sandbox";
import * as Effect from "effect/Effect";

import {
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
    operation: "read",
  },
  {
    call: async (fs: SandboxFs, path: string, signal: AbortSignal) =>
      await fs.readBytes(path, { signal }),
    name: "readBytes()",
    operation: "read",
  },
  {
    call: async (fs: SandboxFs, path: string, signal: AbortSignal) => {
      await fs.write(path, "text", { signal });
    },
    name: "write()",
    operation: "write",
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
