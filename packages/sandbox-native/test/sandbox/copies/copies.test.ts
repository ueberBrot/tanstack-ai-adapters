import { afterAll, describe, expect, it } from "@effect/vitest";
import type { SandboxHandle } from "@tanstack/ai-sandbox";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import { createCoverageTracker, createTrace } from "vitest-spock";
import { runSpockTrace } from "vitest-spock/node";

import {
  isSupported,
  native,
  nativeSandbox,
} from "../../platform.test-utils.ts";
import type { NativeSandboxOptions } from "../../platform.test-utils.ts";
import {
  abortOnceFolderAppears,
  destroyAll,
  eventually,
  fileOf,
} from "../../sandbox.test-utils.ts";
import {
  createWorld,
  foldersIn,
  forkOf,
  rejection,
  removeWith,
  restoreWith,
  runInBox,
  sh,
  snapshotOf,
} from "./copies.test-utils.ts";

const BoxName = Schema.Literals(["b1", "b2", "b3"]);

const Failure = Schema.Literals(["none", "abort", "unreadable"]);

const CopyEnd = Schema.Literals([...Failure.literals, "destroy"]);

const Op = Schema.Union([
  Schema.TaggedStruct("write", {
    b: BoxName,
    content: Schema.Literals([0, 1]),
  }),
  Schema.TaggedStruct("fork", { b: BoxName, failure: CopyEnd }),
  Schema.TaggedStruct("snapshot", { b: BoxName, failure: CopyEnd }),
  Schema.TaggedStruct("restore", {
    allows: Schema.Boolean,
    b: BoxName,
    failure: Failure,
  }),
  Schema.TaggedStruct("restart", {}),
  Schema.TaggedStruct("resume", { b: BoxName }),
  Schema.TaggedStruct("destroy", { b: BoxName }),
  Schema.TaggedStruct("deleteSnapshot", { b: BoxName }),
]).pipe(Schema.toTaggedUnion("_tag"));

const Run = Schema.Struct({
  network: Schema.Boolean,
  ops: Schema.Array(Op).check(Schema.isMinLength(4), Schema.isMaxLength(12)),
  workspace: Schema.Literals(["own", "dir-keep", "dir-remove"]),
});

const RecordOnDisk = Schema.fromJsonString(
  Schema.Struct({
    mount: Schema.Literals(["Clone", "Direct", "Fork", "Snapshot"]),
    network: Schema.Boolean,
  })
);

type Box = typeof BoxName.Type;

const boxNames = BoxName.literals;

const kinds = {
  Clone: "Own",
  Direct: "Own",
  Fork: "Fork",
  Snapshot: "Snapshot",
} as const;

const denyNetwork = { capabilities: { network: "deny" } } as const;

const lookScript = `if [ -d "$1" ]; then echo there; else echo gone; fi
if [ -f "$1/workspace/value" ]; then cat "$1/workspace/value"; else echo 0; fi
if [ -e "$1/workspace/denied" ]; then echo denied; else echo clean; fi
${native.readRecord('"$1"')}`;

const lookAt = (id: string) =>
  sh(lookScript, [id]).pipe(
    Effect.map((text) => {
      const [there, value, denied, ...record] = text.split("\n");

      return {
        content: Number(value),
        denied: denied === "denied",
        record: Schema.decodeUnknownOption(RecordOnDisk)(record.join("\n")),
        there: there === "there",
      };
    })
  );

const folderOf = ({
  record,
  there,
}: Effect.Success<ReturnType<typeof lookAt>>) =>
  there
    ? Option.match(record, {
        onNone: () => "Leftover" as const,
        onSome: ({ mount }) => ({ There: kinds[mount] }),
      })
    : "Gone";

const isLive = async (box: SandboxHandle) =>
  await box.process
    .exec("true")
    .then(({ exitCode }) => exitCode === 0)
    .catch(() => false);

const observe = Effect.fnUntraced(function* observe({
  network,
  workspace,
}: Pick<typeof Run.Type, "network" | "workspace">) {
  const { base, dir } = yield* createWorld;
  const withDir = workspace !== "own";
  const removesDir = workspace === "dir-remove";

  yield* sh('echo 0 > "$1/value"; echo secret > "$1/denied"', [dir]);

  const options: NativeSandboxOptions = {
    baseDir: base,
    fork: true,
    snapshots: !withDir,
    ...(withDir && {
      removeOnDestroy: removesDir,
      secrets: { deny: { files: [`${dir}/denied`] } },
      dir,
    }),
  };

  const startProvider = () => nativeSandbox(options);

  let provider = startProvider();

  const ids = new Map<Box, string>();
  const failed = new Map<Box, readonly string[]>();
  const held = new Map<Box, SandboxHandle>();
  const opened: SandboxHandle[] = [];

  const forget = async (id: string) => {
    await provider.destroy({ id });

    if (!withDir) {
      await removeWith(provider, id);
    }
  };

  yield* Effect.addFinalizer(() =>
    destroyAll(opened).pipe(
      Effect.andThen(
        Effect.promise(async () => {
          await Promise.all([...ids.values()].map(forget));
        })
      )
    )
  );

  const trace = createTrace({
    removes_dir: removesDir,
    with_dir: withDir,
  });

  const hold = (b: Box, box: SandboxHandle) => {
    ids.set(b, box.id);

    held.set(b, box);

    opened.push(box);
  };

  const unused = () =>
    boxNames.find((name) => !ids.has(name) && !failed.has(name));

  const look = (seen: Map<string, unknown>) =>
    Effect.fnUntraced(function* lookAtBox(b: Box) {
      const id = ids.get(b);
      const box = held.get(b);
      const strays = failed.get(b);

      seen.set(
        `live[${b}]`,
        box !== undefined &&
          (yield* Effect.promise(async () => await isLive(box)))
      );

      if (id !== undefined) {
        const found = yield* lookAt(id);

        seen.set(`folder[${b}]`, folderOf(found));

        seen.set(`record[${b}]`, Option.isSome(found.record));

        if (found.there) {
          seen.set(`files[${b}]`, found.content);

          seen.set(`denied[${b}]`, found.denied);
        }

        if (Option.isSome(found.record)) {
          seen.set(`network[${b}]`, found.record.value.network);
        }
      } else if (strays === undefined) {
        seen.set(`folder[${b}]`, "Unused");
      } else {
        const now = yield* foldersIn(base);

        seen.set(
          `folder[${b}]`,
          now.some((name) => strays.includes(name)) ? "Leftover" : "Gone"
        );
      }
    });

  const saw = Effect.fnUntraced(function* saw() {
    const dirValue = (yield* sh('if [ -d "$1" ]; then cat "$1/value"; fi', [
      dir,
    ])).trim();

    const seen = new Map<string, unknown>([
      ["dir", withDir && dirValue !== "" ? { Some: Number(dirValue) } : "None"],
    ]);

    yield* Effect.forEach(boxNames, look(seen), {
      concurrency: "unbounded",
      discard: true,
    });

    trace.saw(Record.fromEntries(seen));
  });

  const copy = Effect.fnUntraced(function* copy(
    from: Box,
    failure: typeof CopyEnd.Type,
    begin: (to: Box) => void,
    call: (signal: AbortSignal) => Promise<SandboxHandle | { id: string }>
  ) {
    const to = unused();
    const id = ids.get(from);

    if (to === undefined || id === undefined) {
      return;
    }

    begin(to);

    const inOwn = `${id}/workspace`;

    const locked = `${(yield* lookAt(inOwn)).there ? inOwn : dir}/locked`;
    const before = yield* foldersIn(base);
    const controller = new AbortController();

    if (failure === "unreadable") {
      yield* sh('mkdir -m 000 "$1"', [locked]);
    }

    const stop =
      failure === "abort"
        ? yield* abortOnceFolderAppears(base, controller)
        : Effect.void;

    const destroying = yield* Effect.forkScoped(
      eventually(
        foldersIn(base),
        ({ length }) => length > before.length,
        "4 seconds"
      ).pipe(
        Effect.andThen(
          Effect.promise(async () => {
            await held.get(from)?.destroy();

            held.delete(from);
          })
        ),
        Effect.when(Effect.succeed(failure === "destroy"))
      )
    );

    const made = yield* Effect.option(
      Effect.tryPromise(async () => await call(controller.signal))
    );

    const wasDestroyed = Option.isSome(yield* Fiber.join(destroying));

    yield* stop;

    if (failure === "unreadable") {
      yield* sh('rmdir "$1"', [locked]);
    }

    if (Option.isNone(made)) {
      const after = yield* foldersIn(base);

      failed.set(
        to,
        after.filter((name) => !before.includes(name))
      );

      if (wasDestroyed) {
        trace.step("destroy_during_copy", [from]);
      } else {
        trace.step("fail_copy", [to]);
      }

      return;
    }

    if (Predicate.hasProperty(made.value, "process")) {
      hold(to, made.value);
    } else {
      ids.set(to, made.value.id);
    }

    trace.step("finish_copy", [to]);

    if (wasDestroyed) {
      trace.step("destroy", [from]);
    }
  }, Effect.scoped);

  const perform = Op.match({
    deleteSnapshot: ({ b }) =>
      Effect.gen(function* deleteSnapshot() {
        const id = ids.get(b);

        if (id === undefined || withDir) {
          return;
        }

        yield* Effect.promise(async () => {
          await removeWith(provider, id);
        });

        trace.step("delete_snapshot", [b]);
      }),
    destroy: ({ b }) =>
      Effect.gen(function* destroy() {
        const id = ids.get(b);

        if (id === undefined) {
          return;
        }

        yield* Effect.promise(async () => {
          await (held.get(b)?.destroy() ?? provider.destroy({ id }));
        });

        held.delete(b);

        trace.step("destroy", [b]);
      }),
    fork: ({ b, failure }) =>
      Effect.gen(function* fork() {
        const box = held.get(b);

        if (box !== undefined) {
          yield* copy(
            b,
            failure,
            (to) => {
              trace.step("begin_fork", [b, to]);
            },
            async (signal) => await forkOf(box, signal)
          );
        }
      }),
    restart: () =>
      Effect.sync(() => {
        if (held.size > 0) {
          provider = startProvider();

          held.clear();

          trace.step("restart");
        }
      }),
    restore: ({ allows, b, failure }) =>
      Effect.gen(function* restore() {
        const id = ids.get(b);

        if (id === undefined || withDir) {
          return;
        }

        const input = {
          snapshotId: id,
          ...(!allows && { policy: denyNetwork }),
        };

        const { record } = yield* lookAt(id);

        if (Option.exists(record, ({ mount }) => mount === "Snapshot")) {
          yield* copy(
            b,
            failure,
            (to) => {
              trace.step("begin_restore", [b, to, allows]);
            },
            async (signal) => await restoreWith(provider, { ...input, signal })
          );

          return;
        }

        const refused = yield* rejection(
          async () => await restoreWith(provider, input)
        );

        if (!refused.includes("it is gone, or it is no snapshot")) {
          throw new Error(`restoreSnapshot() did not refuse: ${refused}`);
        }

        trace.step("refuse_restore", [b]);
      }),
    resume: ({ b }) =>
      Effect.gen(function* resume() {
        const id = ids.get(b);

        if (id === undefined || held.has(b)) {
          return;
        }

        const box = yield* Effect.promise(
          async () => await provider.resume({ id })
        );

        if (box === null) {
          trace.step("resume_null", [b]);

          return;
        }

        hold(b, box);

        trace.step("resume", [b]);
      }),
    snapshot: ({ b, failure }) =>
      Effect.gen(function* snapshot() {
        const box = held.get(b);

        if (box !== undefined && !withDir) {
          yield* copy(
            b,
            failure,
            (to) => {
              trace.step("begin_snapshot", [b, to]);
            },
            async (signal) => await snapshotOf(box, undefined, signal)
          );
        }
      }),
    write: ({ b, content }) =>
      Effect.gen(function* write() {
        const box = held.get(b);

        if (box !== undefined) {
          yield* runInBox(box, `echo ${content} > value`);

          trace.step("write", [b, content]);
        }
      }),
  });

  hold(
    "b1",
    yield* Effect.promise(
      async () => await provider.create(network ? {} : { policy: denyNetwork })
    )
  );

  trace.step("create", ["b1", network]);

  yield* saw();

  return {
    run: (op: typeof Op.Type) => perform(op).pipe(Effect.andThen(saw())),
    trace,
  };
});

const coverage = createCoverageTracker();

const runAgainstSpec = Effect.fnUntraced(function* runAgainstSpec({
  ops,
  ...world
}: typeof Run.Type) {
  const { run, trace } = yield* observe(world);

  yield* Effect.forEach(ops, run, { discard: true });

  const rootDir = yield* fileOf(new URL("../../../../..", import.meta.url));

  const report = yield* Effect.promise(
    async () =>
      await runSpockTrace(
        {
          model: "copies",
          ndjson: trace.toNdjson(),
          spec: "spec/sandbox_native/folders_copies.spock",
        },
        { rootDir }
      )
  );

  if (report.outcome.kind === "matches") {
    coverage.record(report, trace.lines());
  }

  return report.outcome;
}, Effect.scoped);

const matches = { kind: "matches" };

const parts = 4;

const { cases } = Op;

describe.skipIf(!isSupported)(
  "the copies of sandboxes against spec/sandbox_native/folders_copies.spock",
  () => {
    afterAll(() => {
      const { leafActions } = coverage.snapshot();

      coverage.assertCoverage({
        requireActions: leafActions.filter(
          (name) => name !== "Copies::write_unrecorded"
        ),
      });
    });

    it.live(
      "keeps a snapshot apart from its sandbox, and from resume(), destroy() and a restore of a sandbox",
      Effect.fnUntraced(function* keepsSnapshotApart() {
        expect(
          yield* runAgainstSpec({
            network: true,
            ops: [
              cases.write.make({ b: "b1", content: 1 }),
              cases.snapshot.make({ b: "b1", failure: "none" }),
              cases.write.make({ b: "b1", content: 0 }),
              cases.resume.make({ b: "b2" }),
              cases.destroy.make({ b: "b2" }),
              cases.deleteSnapshot.make({ b: "b1" }),
              cases.restore.make({ allows: true, b: "b1", failure: "none" }),
            ],
            workspace: "own",
          })
        ).toStrictEqual(matches);
      })
    );

    it.live(
      "restores a snapshot of a sandbox that is gone in a new process, and keeps what it restored when the snapshot goes",
      Effect.fnUntraced(function* restoresInNewProcess() {
        expect(
          yield* runAgainstSpec({
            network: true,
            ops: [
              cases.write.make({ b: "b1", content: 1 }),
              cases.snapshot.make({ b: "b1", failure: "none" }),
              cases.destroy.make({ b: "b1" }),
              cases.restart.make({}),
              cases.restore.make({ allows: false, b: "b2", failure: "none" }),
              cases.restart.make({}),
              cases.deleteSnapshot.make({ b: "b2" }),
              cases.resume.make({ b: "b2" }),
              cases.resume.make({ b: "b3" }),
            ],
            workspace: "own",
          })
        ).toStrictEqual(matches);
      })
    );

    it.live.each([
      {
        name: "fork()",
        ops: [
          cases.fork.make({ b: "b1", failure: "unreadable" }),
          cases.fork.make({ b: "b1", failure: "none" }),
        ],
      },
      {
        name: "snapshot()",
        ops: [
          cases.snapshot.make({ b: "b1", failure: "unreadable" }),
          cases.snapshot.make({ b: "b1", failure: "none" }),
        ],
      },
      {
        name: "restoreSnapshot()",
        ops: [
          cases.snapshot.make({ b: "b1", failure: "none" }),
          cases.restore.make({ allows: true, b: "b2", failure: "unreadable" }),
          cases.write.make({ b: "b1", content: 1 }),
        ],
      },
    ])("leaves nothing of a $name that fails", ({ ops }) =>
      Effect.gen(function* leavesNothing() {
        expect(
          yield* runAgainstSpec({ network: false, workspace: "own", ops })
        ).toStrictEqual(matches);
      })
    );

    it.live.each([
      {
        failing: cases.fork.make({ b: "b1", failure: "destroy" }),
        name: "fork() that destroy() of the sandbox ends, and removes dir",
        workspace: "dir-remove" as const,
      },
      {
        failing: cases.snapshot.make({ b: "b1", failure: "destroy" }),
        name: "snapshot() that destroy() of the sandbox ends",
        workspace: "own" as const,
      },
    ])("leaves nothing of a $name", ({ failing, workspace }) =>
      Effect.gen(function* endsWithItsSandbox() {
        expect(
          yield* runAgainstSpec({
            network: false,
            ops: [
              cases.write.make({ b: "b1", content: 1 }),
              failing,
              cases.resume.make({ b: "b1" }),
              cases.destroy.make({ b: "b1" }),
            ],
            workspace,
          })
        ).toStrictEqual(matches);
      })
    );

    it.live(
      "keeps dir from its forks, also when destroy() of the first sandbox removes it",
      Effect.fnUntraced(function* keepsDirFromForks() {
        expect(
          yield* runAgainstSpec({
            network: true,
            ops: [
              cases.write.make({ b: "b1", content: 1 }),
              cases.fork.make({ b: "b1", failure: "none" }),
              cases.write.make({ b: "b2", content: 0 }),
              cases.fork.make({ b: "b2", failure: "none" }),
              cases.destroy.make({ b: "b2" }),
              cases.destroy.make({ b: "b1" }),
              cases.write.make({ b: "b3", content: 1 }),
            ],
            workspace: "dir-remove",
          })
        ).toStrictEqual(matches);
      })
    );

    for (const part of Array.from({ length: parts }, (_, index) => index + 1)) {
      it.live.prop(
        `keeps every run of fork(), snapshot() and restoreSnapshot() with aborts and failures within the spec, part ${part} of ${parts}`,
        [Run],
        ([input]) =>
          runAgainstSpec(input).pipe(
            Effect.map((outcome) => outcome.kind === "matches")
          ),
        { arbitrary: { runs: 1 } }
      );
    }
  }
);
