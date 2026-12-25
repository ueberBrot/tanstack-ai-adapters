import { describe, expect, it } from "@effect/vitest";
import type { SandboxHandle } from "@tanstack/ai-sandbox";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { pipe } from "effect/Function";
import * as Option from "effect/Option";
import * as Sink from "effect/Sink";

import type { LaunchOf, Platform } from "../../../src/platform/platform.ts";
import { systemFailure } from "../../../src/platform/systemFailure.ts";
import {
  isLinux,
  isSupported,
  nativeSandbox,
} from "../../platform.test-utils.ts";
import {
  destroyWhenScopeCloses,
  hostWithPlatform,
  isRunning,
  providerWith,
  textOf,
} from "../../sandbox.test-utils.ts";
import { rejection } from "../copies/copies.test-utils.ts";

const leftover =
  '(trap "" TERM; while :; do echo x >> beats; sleep 0.02; done) >/dev/null 2>&1 & sleep 0.1';

const beatsAfter = Effect.fnUntraced(function* beatsAfter(
  box: SandboxHandle,
  run: (command: string) => Promise<number>
) {
  yield* Effect.promise(async () => {
    await run(leftover);
  });

  const first = yield* Effect.promise(async () => await box.fs.read("beats"));

  yield* Effect.sleep("150 millis");

  return {
    later: yield* Effect.promise(async () => await box.fs.read("beats")),
    first,
  };
});

const output = async (box: SandboxHandle, command: string) => {
  const { stdout } = await box.process.exec(command);

  return stdout;
};

const unreadable = systemFailure("Unknown", {
  method: "read",
  module: "stdout",
});

const withoutOutput =
  (launchOf: LaunchOf<string>) =>
  (...launched: Parameters<LaunchOf<string>>) =>
    launchOf(...launched).pipe(
      Effect.map((launch) => ({
        ...launch,
        options: { ...launch.options, stdout: Sink.fail(unreadable) },
      }))
    );

const blockThisProcess = (milliseconds: number) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
};

type Group = Option.Option.Value<
  Effect.Success<ReturnType<Platform["Service"]["groupOf"]>>
>;

const reportingEnds = () => {
  const events: string[] = [];
  const groups: Group[] = [];

  const reportEnd = Effect.sync(() => {
    events.push("the sandbox ended");
  });

  const reporting = (group: Group) => {
    groups.push(group);

    return { ...group, ended: Effect.tap(group.ended, reportEnd) };
  };

  return {
    events,
    groups,
    provider: providerWith((platform) => ({
      groupOf: (handle) =>
        Effect.map(platform.groupOf(handle), Option.map(reporting)),
    })),
  };
};

describe.skipIf(!isSupported)("the end of a command", () => {
  it.live.each([
    {
      call: "exec()",
      runIn: (box: SandboxHandle) => async (command: string) => {
        const { exitCode } = await box.process.exec(command);

        return exitCode;
      },
    },
    {
      call: "wait() of spawn()",
      runIn: (box: SandboxHandle) => async (command: string) => {
        const { wait } = await box.process.spawn(command);

        return await wait();
      },
    },
  ])(
    "comes only after $call stopped the processes that the command left behind, also one that ignores SIGTERM",
    Effect.fnUntraced(function* comesOnlyAfterStopped({ runIn }) {
      const box = yield* destroyWhenScopeCloses(
        async () => await nativeSandbox().create({})
      );

      const { first, later } = yield* beatsAfter(box, runIn(box));

      expect(first).not.toBe("");

      expect(later).toBe(first);
    })
  );

  it.live(
    "leaves the output of spawn() to a reader who comes after it",
    Effect.fnUntraced(function* leavesTheOutput() {
      const box = yield* destroyWhenScopeCloses(
        async () => await nativeSandbox().create({})
      );

      const { code, stderr, stdout } = yield* Effect.promise(async () => {
        const child = await box.process.spawn(
          "printf %20000s out; printf %20000s err >&2; exit 3"
        );

        return {
          code: await child.wait(),
          stderr: await textOf(child.stderr),
          stdout: await textOf(child.stdout),
        };
      });

      expect({ code, stderr, stdout }).toStrictEqual({
        code: 3,
        stderr: "err".padStart(20_000),
        stdout: "out".padStart(20_000),
      });
    })
  );

  it.live(
    "ends the output of spawn() and exec() when destroy() stops the command",
    Effect.fnUntraced(function* endsTheOutput() {
      const command = "echo started; echo x >> ready; exec sleep 60";

      const box = yield* destroyWhenScopeCloses(
        async () => await nativeSandbox().create({})
      );

      const { ran, spawned } = yield* Effect.promise(async () => {
        const child = await box.process.spawn(command);

        const running = box.process.exec(command);
        const reading = textOf(child.stdout);

        await expect
          .poll(async () => await output(box, "cat ready"))
          .toBe("x\nx\n");

        await box.destroy();

        return { ran: await running, spawned: await reading };
      });

      expect({ ran, spawned }).toStrictEqual({
        ran: { exitCode: 143, stderr: "", stdout: "started\n" },
        spawned: "started\n",
      });
    })
  );

  it.live(
    "comes before exec() rejects when its output cannot be read",
    Effect.fnUntraced(function* endsOnFailure() {
      const pids: number[] = [];

      const provider = providerWith((platform) => ({
        command: (rules) => withoutOutput(platform.command(rules)),
        groupOf: (handle) => {
          pids.push(handle.pid);

          return platform.groupOf(handle);
        },
      }));

      const box = yield* destroyWhenScopeCloses(
        async () => await provider.create({})
      );

      pids.length = 0;

      const error = yield* rejection(
        async () => await box.process.exec("echo text; exec sleep 60")
      );

      expect({ error, running: pids.filter(isRunning) }).toStrictEqual({
        error: unreadable.message,
        running: [],
      });

      expect(pids).toHaveLength(1);
    })
  );

  it.live(
    "closes the input of a command that destroy() stops, so that it can end by itself when it ignores SIGTERM",
    Effect.fnUntraced(function* closesTheInput() {
      const box = yield* destroyWhenScopeCloses(
        async () => await nativeSandbox().create({})
      );

      const code = yield* Effect.promise(async () => {
        const child = await box.process.spawn(
          'trap "" TERM; echo x > ready; cat > /dev/null; exit 7'
        );

        await expect.poll(async () => await box.fs.exists("ready")).toBe(true);

        await box.destroy();

        return await child.wait();
      });

      expect(code).toBe(7);
    })
  );

  it.live(
    "comes only after its processes stopped when destroy() follows spawn() at once",
    Effect.fnUntraced(function* comesOnlyAfterIts() {
      const fs = yield* FileSystem.FileSystem;

      const dir = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "seatbelt-end-" })
      );

      const read = fs.readFileString(`${dir}/beats`);

      const box = yield* Effect.acquireRelease(
        Effect.promise(async () => await nativeSandbox({ dir }).create({})),
        (made) =>
          Effect.promise(async () => {
            await made.destroy();
          })
      );

      yield* Effect.promise(async () => {
        const { wait } = await box.process.spawn(`${leftover}; sleep 60`);

        blockThisProcess(300);

        void box.destroy();

        await wait();
      });

      const first = yield* read;

      yield* Effect.sleep("150 millis");

      const later = yield* read;

      expect(first).not.toBe("");

      expect(later).toBe(first);
    }, Effect.provide(hostWithPlatform))
  );

  it.live.skipIf(!isLinux)(
    "comes only after the first process of its sandbox is gone, which ends after all others there",
    Effect.fnUntraced(function* comesAfterTheSandbox() {
      const { events, groups, provider } = reportingEnds();

      const box = yield* destroyWhenScopeCloses(
        async () => await provider.create({})
      );

      const child = yield* Effect.promise(
        async () => await box.process.spawn("sleep 60")
      );

      const early = yield* pipe(
        groups.slice(-1),
        Effect.forEach(({ ended }) => Effect.timeoutOption(ended, "50 millis"))
      );

      yield* Effect.promise(async () => {
        void box.destroy();

        await child.wait();
      });

      events.push("wait() resolved");

      expect({ early, events }).toStrictEqual({
        early: [Option.none()],
        events: ["the sandbox ended", "wait() resolved"],
      });
    })
  );
});
