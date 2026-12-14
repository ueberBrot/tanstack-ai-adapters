import { afterAll, describe, expect, it } from "@effect/vitest";
import type { SandboxHandle } from "@tanstack/ai-sandbox";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Match from "effect/Match";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { createCoverageTracker, createTrace } from "vitest-spock";
import type { Trace } from "vitest-spock";
import { runSpockTrace } from "vitest-spock/node";

import type { SeatbeltSandboxOptions } from "../../src/seatbelt-options.ts";
import { seatbeltSandbox } from "../../src/seatbelt.ts";
import {
  hostWithCommands,
  inSequence,
  onHost,
  recordOf,
} from "./seatbelt.test-utils.ts";

const onMacos = process.platform === "darwin";

const repository = await onHost(
  Effect.gen(function* repositoryRoot() {
    const path = yield* Path.Path;

    return path.resolve(
      yield* path.fromFileUrl(new URL("../../../..", import.meta.url))
    );
  })
);

const ProvName = Schema.Literals(["p1", "p2"]);

const BoxName = Schema.Literals(["b1", "b2"]);

const Abort = Schema.Literals(["none", "before", "during"]);

const Mount = Schema.Literals([
  "clone-keep",
  "clone-remove",
  "dir-keep",
  "dir-remove",
]);

const Op = Schema.Union([
  Schema.TaggedStruct("create", { abort: Abort, p: ProvName }),
  Schema.TaggedStruct("createFailing", { p: ProvName }),
  Schema.TaggedStruct("createAbortedOnceMade", { p: ProvName }),
  Schema.TaggedStruct("resume", { abort: Abort, b: BoxName, p: ProvName }),
  Schema.TaggedStruct("resumeFailing", { b: BoxName, p: ProvName }),
  Schema.TaggedStruct("destroy", { abort: Abort, b: BoxName, p: ProvName }),
  Schema.TaggedStruct("destroyThenResume", { b: BoxName, p: ProvName }),
  Schema.TaggedStruct("move", { b: BoxName }),
  Schema.TaggedStruct("lock", { b: BoxName, p: ProvName }),
]);

const Run = Schema.Struct({
  ops: Schema.Array(Op).check(Schema.isMinLength(3), Schema.isMaxLength(10)),
  options: Schema.Struct({ p1: Mount, p2: Mount }),
});

type Prov = typeof ProvName.Type;

type Box = typeof BoxName.Type;

type MountName = typeof Mount.Type;

const boxes = ["b1", "b2"] as const;

const recOf = (mount: MountName) => ({
  mount: mount.startsWith("dir") ? { Direct: "d1" } : "Clone",
  remove: mount.endsWith("remove"),
});

const exists = async (path: string) =>
  await onHost(
    Effect.gen(function* existsOnHost() {
      const fs = yield* FileSystem.FileSystem;

      return yield* fs.exists(path);
    })
  );

const signalFor = (abort: typeof Abort.Type) => {
  if (abort === "before") {
    return AbortSignal.abort(new Error("aborted before the call"));
  }

  return abort === "during" ? AbortSignal.timeout(5) : undefined;
};

const withSignal = <A extends object>(input: A, signal?: AbortSignal) =>
  signal === undefined ? input : { ...input, signal };

const rejects = async (call: Promise<unknown>) =>
  await call.then(() => false).catch(() => true);

const coverage = createCoverageTracker();

const traceOutcome = async (trace: Trace) => {
  const report = await runSpockTrace(
    {
      model: "folders",
      ndjson: trace.toNdjson(),
      spec: "spec/sandbox-native-folders.spock",
    },
    { rootDir: repository }
  );

  if (report.outcome.kind === "matches") {
    coverage.record(report, trace.lines());
  }

  return report.outcome;
};

const makeWorld = async () =>
  await onHost(
    Effect.gen(function* makeFolders() {
      const fs = yield* FileSystem.FileSystem;

      const root = yield* fs.realPath(
        yield* fs.makeTempDirectory({ prefix: "seatbelt-folders-" })
      );

      yield* fs.makeDirectory(`${root}/d1`);

      yield* fs.writeFileString(`${root}/d1/keep`, "the user's files");

      yield* fs.writeFileString(`${root}/not-a-folder`, "");

      yield* fs.makeDirectory(`${root}/boxes`);

      return root;
    })
  );

const removeWorld = async (root: string) => {
  await Effect.runPromise(
    Effect.gen(function* removeFolders() {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

      yield* spawner.exitCode(
        ChildProcess.make("/bin/chmod", ["-R", "u+rwx", root])
      );

      yield* fs.remove(root, { force: true, recursive: true });
    }).pipe(Effect.provide(hostWithCommands))
  );
};

const optionsIn = (root: string, mount: MountName) => {
  const options: SeatbeltSandboxOptions = {
    baseDir: `${root}/boxes`,
    removeOnDestroy: mount.endsWith("remove"),
  };

  return mount.startsWith("dir") ? { ...options, dir: `${root}/d1` } : options;
};

const observe = (root: string, mounts: Readonly<Record<Prov, MountName>>) => {
  const trace = createTrace({
    options: [
      ["p1", recOf(mounts.p1)],
      ["p2", recOf(mounts.p2)],
    ],
  });

  const providerOf = (mount: MountName, extra: SeatbeltSandboxOptions = {}) =>
    seatbeltSandbox({ ...optionsIn(root, mount), ...extra });

  const providers = { p1: providerOf(mounts.p1), p2: providerOf(mounts.p2) };

  const failing = { allowWrite: [`${root}/not-a-folder/cache`] };

  const failingTwins = {
    p1: providerOf(mounts.p1, { filesystem: failing }),
    p2: providerOf(mounts.p2, { filesystem: failing }),
  };

  const ids = new Map<Box, string>();
  const creators = new Map<Box, Prov>();
  const held = new Map<string, SandboxHandle>();
  const moved = new Set<Box>();
  const opened: SandboxHandle[] = [];

  const key = (p: Prov, b: Box) => `${p} ${b}`;

  const folderOf = async (b: Box) => {
    const id = ids.get(b) ?? "";
    const creator = creators.get(b) ?? "p1";

    if (!(await exists(id))) {
      return "Gone";
    }

    const recorded = await recordOf(id)
      .then(() => true)
      .catch(() => false);

    return recorded ? { Recorded: recOf(mounts[creator]) } : "Bare";
  };

  const workspaceOf = async (b: Box) => {
    const id = ids.get(b) ?? "";
    const creator = creators.get(b) ?? "p1";

    if (mounts[creator].startsWith("dir")) {
      return "NoFiles";
    }

    const there = await exists(`${id}/workspace`);

    if (moved.has(b)) {
      return there ? "Recreated" : "Moved";
    }

    return there ? "Files" : "NoFiles";
  };

  const dirOf = async () => {
    if (await exists(`${root}/d1/keep`)) {
      return "Kept";
    }

    return (await exists(`${root}/d1`)) ? "Empty" : "Removed";
  };

  const strays = async () =>
    await onHost(
      Effect.gen(function* listBase() {
        const fs = yield* FileSystem.FileSystem;
        const base = `${root}/boxes`;
        const known = new Set(ids.values());

        const names = (yield* fs.exists(base))
          ? yield* fs.readDirectory(base)
          : [];

        return names
          .map((name) => `${base}/${name}`)
          .filter((path) => !known.has(path));
      })
    );

  const saw = async () => {
    const seen = new Map<string, unknown>([["dirs[d1]", await dirOf()]]);

    await Promise.all(
      [...creators.keys()].map(async (b) => {
        seen.set(`folder[${b}]`, await folderOf(b));

        seen.set(`workspace[${b}]`, await workspaceOf(b));
      })
    );

    trace.saw(Object.fromEntries(seen));
  };

  const opens = async (p: Prov, b: Box) => {
    const folder = await folderOf(b);

    const recorded = folder !== "Gone" && folder !== "Bare";
    const same = mounts[creators.get(b) ?? p] === mounts[p];

    const workspace = mounts[p].startsWith("dir")
      ? (await dirOf()) !== "Removed"
      : (await workspaceOf(b)) === "Files";

    return recorded && same && workspace;
  };

  const resumed = (p: Prov, b: Box, handle: SandboxHandle | null) => {
    if (handle === null) {
      trace.step("resume_null", [p, b]);

      return;
    }

    held.set(key(p, b), handle);

    opened.push(handle);

    trace.step("begin_resume", [p, b]);

    trace.step("finish_resume", [p, b]);
  };

  const failCreate = async (p: Prov, b: Box) => {
    trace.step("fail_create", [p, b]);

    const [stray] = await strays();

    if (stray !== undefined) {
      ids.set(b, stray);
    }
  };

  const createIn = async (p: Prov, b: Box, signal?: AbortSignal) => {
    creators.set(b, p);

    trace.step("begin_create", [p, b]);

    const handle = await providers[p]
      .create(withSignal({}, signal))
      .catch(() => {});

    if (handle === undefined) {
      await failCreate(p, b);

      return;
    }

    ids.set(b, handle.id);

    held.set(key(p, b), handle);

    opened.push(handle);

    trace.step("finish_create", [p, b]);
  };

  const perform = Match.type<typeof Op.Type>().pipe(
    Match.tagsExhaustive({
      create: async ({ abort, p }) => {
        const b = boxes.find((box) => !creators.has(box));
        const signal = signalFor(abort);

        if (b === undefined || signal?.aborted === true) {
          expect(
            b === undefined ||
              (await rejects(providers[p].create(withSignal({}, signal))))
          ).toBeTruthy();

          return;
        }

        await createIn(p, b, signal);
      },
      createAbortedOnceMade: async ({ p }) => {
        const b = boxes.find((box) => !creators.has(box));
        const made = new AbortController();

        if (b === undefined) {
          return;
        }

        const watching = Effect.runFork(
          Effect.gen(function* abortOnceMade() {
            const fs = yield* FileSystem.FileSystem;

            yield* Stream.runHead(fs.watch(`${root}/boxes`));

            made.abort(new Error("the sandbox folder appeared"));
          }).pipe(Effect.provide(hostWithCommands))
        );

        await createIn(p, b, made.signal);

        await Effect.runPromise(Fiber.interrupt(watching));
      },
      createFailing: async ({ p }) => {
        const b = boxes.find((box) => !creators.has(box));

        if (b === undefined) {
          return;
        }

        creators.set(b, p);

        trace.step("begin_create", [p, b]);

        await expect(rejects(failingTwins[p].create({}))).resolves.toBeTruthy();

        await failCreate(p, b);
      },
      destroy: async ({ abort, b, p }) => {
        const id = ids.get(b);
        const signal = signalFor(abort);
        const handle = held.get(key(p, b));

        if (id === undefined) {
          return;
        }

        if (signal?.aborted === true) {
          await expect(
            rejects(providers[p].destroy({ id, signal }))
          ).resolves.toBeTruthy();

          if (handle !== undefined) {
            trace.step("aborted_destroy", [p, b]);
          }

          return;
        }

        if (handle === undefined) {
          await providers[p].destroy({ id });

          trace.step("destroy_by_id", [p, b]);

          return;
        }

        trace.step("begin_destroy", [p, b]);

        await handle.destroy();

        held.delete(key(p, b));

        trace.step("finish_destroy", [p, b]);
      },
      destroyThenResume: async ({ b, p }) => {
        const id = ids.get(b) ?? "";
        const handle = held.get(key(p, b));

        if (handle === undefined) {
          return;
        }

        trace.step("begin_destroy", [p, b]);

        const [, again] = await Promise.all([
          handle.destroy(),
          providers[p].resume({ id }),
        ]);

        held.delete(key(p, b));

        trace.step("finish_destroy", [p, b]);

        expect(again).not.toBe(handle);

        resumed(p, b, again);
      },
      lock: async ({ b, p }) => {
        const handle = held.get(key(p, b));

        if (handle === undefined || (await folderOf(b)) === "Gone") {
          return;
        }

        const { exitCode } = await handle.process.exec(
          'mkdir -p "$HOME/locked" && touch "$HOME/locked/file" && chmod 555 "$HOME/locked"'
        );

        expect(exitCode).toBe(0);

        trace.step("lock", [p, b]);
      },
      move: async ({ b }) => {
        const id = ids.get(b) ?? "";

        if ((await workspaceOf(b)) !== "Files" || !(await exists(id))) {
          return;
        }

        await onHost(
          Effect.gen(function* moveAside() {
            const fs = yield* FileSystem.FileSystem;

            yield* fs.rename(`${id}/workspace`, `${root}/moved-${b}`);
          })
        );

        moved.add(b);

        trace.step("move_workspace", [b]);
      },
      resume: async ({ abort, b, p }) => {
        const id = ids.get(b);
        const signal = signalFor(abort);
        const handle = held.get(key(p, b));

        if (id === undefined) {
          return;
        }

        if (signal?.aborted === true) {
          await expect(
            rejects(providers[p].resume({ id, signal }))
          ).resolves.toBeTruthy();

          if (handle !== undefined) {
            trace.step("aborted_resume", [p, b]);
          }

          return;
        }

        const outcome = await providers[p]
          .resume(withSignal({ id }, signal))
          .then((again) => ({ again }))
          .catch(() => {});

        if (handle !== undefined) {
          expect(outcome?.again ?? handle).toBe(handle);

          return;
        }

        if (outcome !== undefined) {
          resumed(p, b, outcome.again);
        }
      },
      resumeFailing: async ({ b, p }) => {
        const id = ids.get(b);

        if (id === undefined || held.has(key(p, b))) {
          return;
        }

        const willOpen = await opens(p, b);

        const failed = await rejects(failingTwins[p].resume({ id }));

        expect(failed).toBe(willOpen);

        for (const action of failed
          ? ["begin_resume", "fail_resume"]
          : ["resume_null"]) {
          trace.step(action, [p, b]);
        }
      },
    })
  );

  const run = async (op: typeof Op.Type) => {
    await perform(op);

    await saw();
  };

  return {
    close: async () => {
      await Promise.all(
        opened.map(async (handle) => {
          await handle.destroy().catch(() => null);
        })
      );
    },
    run,
    trace,
  };
};

const runAgainstSpec = async ({ ops, options }: typeof Run.Type) => {
  const root = await makeWorld();

  const world = observe(root, options);

  try {
    await inSequence(ops.length, async (at) => {
      const op = ops[at];

      if (op !== undefined) {
        await world.run(op);
      }
    });

    return await traceOutcome(world.trace);
  } finally {
    await world.close();

    await removeWorld(root);
  }
};

const matches = { kind: "matches" };

describe.skipIf(!onMacos)(
  "the folders of sandboxes against spec/sandbox-native-folders.spock",
  () => {
    afterAll(() => {
      const { leafActions } = coverage.snapshot();

      coverage.assertCoverage({
        requireActions: leafActions.filter(
          (name) =>
            name !== "Life::resume_closing" && name !== "Life::write_record"
        ),
      });
    });

    it("keeps another project, a workspace moved away and a sandbox whose call aborted, and removes a read-only folder", async () => {
      await expect(
        runAgainstSpec({
          ops: [
            { _tag: "create", abort: "none", p: "p1" },
            { _tag: "lock", b: "b1", p: "p1" },
            { _tag: "resume", abort: "before", b: "b1", p: "p1" },
            { _tag: "destroy", abort: "before", b: "b1", p: "p1" },
            { _tag: "destroyThenResume", b: "b1", p: "p1" },
            { _tag: "resume", abort: "none", b: "b1", p: "p2" },
            { _tag: "destroy", abort: "none", b: "b1", p: "p2" },
            { _tag: "destroy", abort: "none", b: "b1", p: "p1" },
            { _tag: "resumeFailing", b: "b1", p: "p1" },
            { _tag: "resume", abort: "none", b: "b1", p: "p1" },
            { _tag: "destroy", abort: "none", b: "b1", p: "p1" },
            { _tag: "move", b: "b1" },
            { _tag: "resume", abort: "none", b: "b1", p: "p1" },
            { _tag: "createFailing", p: "p2" },
          ],
          options: { p1: "clone-keep", p2: "dir-remove" },
        })
      ).resolves.toStrictEqual(matches);
    });

    it("removes dir with removeOnDestroy only through destroy(), never through a create() that fails", async () => {
      await expect(
        runAgainstSpec({
          ops: [
            { _tag: "createFailing", p: "p1" },
            { _tag: "create", abort: "none", p: "p1" },
            { _tag: "lock", b: "b2", p: "p1" },
            { _tag: "destroy", abort: "none", b: "b2", p: "p1" },
          ],
          options: { p1: "dir-remove", p2: "clone-keep" },
        })
      ).resolves.toStrictEqual(matches);
    });

    it("removes the sandbox folder of a create() whose signal aborts once the folder is there", async () => {
      await expect(
        runAgainstSpec({
          ops: [
            { _tag: "createAbortedOnceMade", p: "p1" },
            { _tag: "createAbortedOnceMade", p: "p2" },
          ],
          options: { p1: "clone-remove", p2: "dir-keep" },
        })
      ).resolves.toStrictEqual(matches);
    });

    it.live.prop(
      "keeps every run of create(), resume() and destroy() with aborts and failures within the spec",
      [Run],
      ([input]) =>
        Effect.promise(async () => await runAgainstSpec(input)).pipe(
          Effect.map((outcome) => outcome.kind === "matches")
        ),
      { arbitrary: { runs: 8 } }
    );
  }
);
