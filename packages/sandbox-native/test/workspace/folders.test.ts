import { afterAll, describe, expect, it } from "@effect/vitest";
import type { SandboxHandle } from "@tanstack/ai-sandbox";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Record from "effect/Record";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { createCoverageTracker, createTrace } from "vitest-spock";
import type { Trace } from "vitest-spock";
import { runSpockTrace } from "vitest-spock/node";

import { FolderIdentity } from "../../src/platform/record.ts";
import { folderIdentity } from "../../src/workspace/folders.ts";
import { state } from "../native.test-utils.ts";
import {
  isLinux,
  isSupported,
  native,
  nativeSandbox,
} from "../platform.test-utils.ts";
import type { NativeSandboxOptions } from "../platform.test-utils.ts";
import {
  abortOnceFolderAppears,
  hostWithCommands,
  onHost,
  recordOf,
} from "../sandbox.test-utils.ts";

const repository = onHost(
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
  Schema.TaggedStruct("createNamed", { abort: Abort, p: ProvName }),
  Schema.TaggedStruct("createNamedTwice", { p: ProvName }),
  Schema.TaggedStruct("createFailing", { p: ProvName }),
  Schema.TaggedStruct("createAbortedOnceMade", { p: ProvName }),
  Schema.TaggedStruct("createInDir", { p: ProvName }),
  Schema.TaggedStruct("resume", { abort: Abort, b: BoxName, p: ProvName }),
  Schema.TaggedStruct("resumeFailing", { b: BoxName, p: ProvName }),
  Schema.TaggedStruct("destroy", { abort: Abort, b: BoxName, p: ProvName }),
  Schema.TaggedStruct("destroyWaiters", { b: BoxName, p: ProvName }),
  Schema.TaggedStruct("destroyThenResume", { b: BoxName, p: ProvName }),
  Schema.TaggedStruct("destroyOld", { b: BoxName, p: ProvName }),
  Schema.TaggedStruct("destroyGone", { b: BoxName, p: ProvName }),
  Schema.TaggedStruct("destroyRestored", { b: BoxName, p: ProvName }),
  Schema.TaggedStruct("move", { b: BoxName }),
  Schema.TaggedStruct("replaceDir", {}),
  Schema.TaggedStruct("recreateDir", {}),
  Schema.TaggedStruct("lock", { b: BoxName, p: ProvName }),
  Schema.TaggedStruct("stick", { b: BoxName }),
  Schema.TaggedStruct("unstick", { b: BoxName }),
  Schema.TaggedStruct("stickRecord", { b: BoxName }),
  Schema.TaggedStruct("unstickRecord", { b: BoxName }),
  Schema.TaggedStruct("stickDir", {}),
  Schema.TaggedStruct("unstickDir", {}),
  Schema.TaggedStruct("linkFile", { b: BoxName }),
]).pipe(Schema.toTaggedUnion("_tag"));

const Run = Schema.Struct({
  ops: Schema.Array(Op).check(Schema.isMinLength(3), Schema.isMaxLength(10)),
  options: Schema.Struct({ p1: Mount, p2: Mount }),
});

const RecordOnDisk = Schema.fromJsonString(
  Schema.Struct({
    mount: Schema.Literals(["Clone", "Direct"]),
    removeOnDestroy: Schema.Boolean,
    root: Schema.String,
    rootFolder: FolderIdentity,
    workspace: Schema.String,
    workspaceFolder: FolderIdentity,
  })
);

type Prov = typeof ProvName.Type;

type Box = typeof BoxName.Type;

type MountName = typeof Mount.Type;

type Recorded = typeof RecordOnDisk.Type;

const boxes = ["b1", "b2"] as const;

const lockedFolders = 100;

const recOf = (mount: MountName) => ({
  mount: mount.startsWith("dir") ? { Direct: "d1" } : "Clone",
  remove: mount.endsWith("remove"),
});

const recOfRecord = ({ mount, removeOnDestroy }: Recorded) => ({
  mount: mount === "Direct" ? { Direct: "d1" } : "Clone",
  remove: removeOnDestroy,
});

const exists = Effect.fnUntraced(function* exists(path: string) {
  return yield* onHost(
    Effect.gen(function* existsOnHost() {
      const fs = yield* FileSystem.FileSystem;

      return yield* fs.exists(path);
    })
  );
});

const identityOf = Effect.fnUntraced(function* identityOf(path: string) {
  return Option.getOrUndefined(yield* onHost(folderIdentity(path)));
});

const deviceAndInode = Effect.fnUntraced(function* deviceAndInode(
  path: string
) {
  const { device, inode } = (yield* identityOf(path)) ?? {};

  return [device, inode].join(":");
});

const recordedAt = (id: string) =>
  recordOf(id).pipe(
    Effect.map((text) => Schema.decodeUnknownOption(RecordOnDisk)(text.trim())),
    Effect.orElseSucceed(() => Option.none<Recorded>())
  );

const recordFileOf = (id: string) =>
  `${state}/${id.slice(id.lastIndexOf("/") + 1)}.json`;

const rootsRecordedIn = Effect.fnUntraced(function* rootsRecordedIn(
  base: string
) {
  return yield* onHost(
    Effect.gen(function* listRecords() {
      const fs = yield* FileSystem.FileSystem;
      const names = yield* fs.readDirectory(state);

      const records = yield* Effect.all(
        names
          .filter((name) => name.endsWith(".json"))
          .map((name) =>
            fs
              .readFileString(`${state}/${name}`)
              .pipe(
                Effect.flatMap(Schema.decodeUnknownEffect(RecordOnDisk)),
                Effect.option
              )
          )
      );

      return Arr.getSomes(records)
        .map((record) => record.root)
        .filter((recorded) => recorded.startsWith(`${base}/`));
    })
  );
});

const signalFor = (abort: typeof Abort.Type) => {
  if (abort === "before") {
    return AbortSignal.abort(new Error("aborted before the call"));
  }

  return abort === "during" ? AbortSignal.timeout(5) : undefined;
};

const withSignal = <A extends object>(input: A, signal?: AbortSignal) =>
  signal === undefined ? input : { ...input, signal };

const allRefuse = async (
  providers: readonly ReturnType<typeof nativeSandbox>[],
  message: string
) => {
  await Promise.all(
    providers.map(async (provider) => {
      await expect(provider.create({})).rejects.toThrow(message);
    })
  );
};

const destroyQuietly = (handle: SandboxHandle) =>
  Effect.promise(async () => await settle(handle.destroy()));

const rejects = async (call: Promise<unknown>) =>
  await call.then(() => false).catch(() => true);

const settle = async <A>(call: Promise<A>, signal?: AbortSignal) => {
  const value = await call
    .then((result) => Option.some(result))
    .catch(() => Option.none<A>());

  return { aborted: signal?.aborted === true, value };
};

const isLive = async (handle: SandboxHandle) =>
  await handle.process
    .exec("true")
    .then(() => true)
    .catch(() => false);

const coverage = createCoverageTracker();

const traceOutcome = Effect.fnUntraced(function* traceOutcome(trace: Trace) {
  const rootDir = yield* repository;

  const report = yield* Effect.promise(
    async () =>
      await runSpockTrace(
        {
          model: "folders",
          ndjson: trace.toNdjson(),
          spec: "spec/sandbox_native/folders.spock",
        },
        { rootDir }
      )
  );

  if (report.outcome.kind === "matches") {
    coverage.record(report, trace.lines());
  }

  return report.outcome;
});

const onWorld = Effect.fnUntraced(function* onWorld(
  script: string,
  args: readonly string[]
) {
  return yield* Effect.gen(function* runScript() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    return yield* spawner.exitCode(
      ChildProcess.make("/bin/sh", ["-c", script, "sh", ...args])
    );
  }).pipe(Effect.provide(hostWithCommands));
});

const removeWorld = (root: string) =>
  onWorld(`${native.unlock('"$1"')}; chmod -R u+rwx "$1"; rm -rf "$1"`, [
    root,
  ]).pipe(Effect.orDie);

const createWorld = Effect.fnUntraced(function* createWorld() {
  const root = yield* Effect.acquireRelease(
    onHost(
      Effect.gen(function* createFolders() {
        const fs = yield* FileSystem.FileSystem;

        return yield* fs.realPath(
          yield* fs.makeTempDirectory({ prefix: "seatbelt-folders-" })
        );
      })
    ),
    removeWorld
  );

  yield* onWorld(
    'mkdir "$1/d1" "$1/boxes" && echo files > "$1/d1/keep" && : > "$1/not-a-folder" && echo mine > "$1/linked" && chmod 444 "$1/linked"',
    [root]
  );

  return root;
});

const optionsIn = (root: string, mount: MountName) => {
  const options: NativeSandboxOptions = {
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

  const providerOf = (mount: MountName, extra: NativeSandboxOptions = {}) =>
    nativeSandbox({ ...optionsIn(root, mount), ...extra });

  const providers = { p1: providerOf(mounts.p1), p2: providerOf(mounts.p2) };

  const failing = { allowWrite: [`${root}/not-a-folder/cache`] };

  const failingTwins = {
    p1: providerOf(mounts.p1, { filesystem: failing }),
    p2: providerOf(mounts.p2, { filesystem: failing }),
  };

  const ids = new Map<Box, string>();
  const creators = new Map<Box, Prov>();
  const held = new Map<string, SandboxHandle>();

  const old = new Map<
    string,
    { readonly failed: boolean; readonly handle: SandboxHandle }
  >();

  const owners = new Map<Prov, Box>();
  const moved = new Set<Box>();
  const stuck = new Set<Box>();
  const stuckRecords = new Set<Box>();
  const opened: SandboxHandle[] = [];

  let replaced = 0;

  let stuckDir = false;

  const key = (p: Prov, b: Box) => `${p} ${b}`;

  const closeHeld = (p: Prov, b: Box, failed = false) => {
    const handle = held.get(key(p, b));

    if (handle !== undefined) {
      old.set(key(p, b), { failed, handle });
    }

    held.delete(key(p, b));
  };

  const freeBox = () => boxes.find((box) => !creators.has(box));

  const records = new Map<Box, Recorded>();

  const recordOfBox = Effect.fnUntraced(function* recordOfBox(b: Box) {
    const known = records.get(b);

    if (known !== undefined) {
      return Option.some(known);
    }

    const read = yield* recordedAt(ids.get(b) ?? "");

    if (Option.isSome(read)) {
      records.set(b, read.value);
    }

    return read;
  });

  const ownRecord = Effect.fnUntraced(function* ownRecord(b: Box) {
    const folder = yield* identityOf(ids.get(b) ?? "");

    if (folder === undefined) {
      return Option.none<Recorded>();
    }

    const record = yield* recordOfBox(b);

    return record.pipe(
      Option.filter(({ rootFolder }) => Equal.equals(rootFolder, folder))
    );
  });

  const recorded = Effect.fnUntraced(function* recorded(b: Box) {
    return Option.isSome(yield* ownRecord(b));
  });

  const folderOf = Effect.fnUntraced(function* folderOf(b: Box) {
    const folder = yield* identityOf(ids.get(b) ?? "");

    if (folder === undefined) {
      return "Gone";
    }

    return Option.match(yield* recordOfBox(b), {
      onNone: () => "Bare",
      onSome: (record) =>
        Equal.equals(record.rootFolder, folder)
          ? { Recorded: recOfRecord(record) }
          : "Gone",
    });
  });

  const isClone = Effect.fnUntraced(function* isClone(b: Box) {
    return Option.match(yield* recordOfBox(b), {
      onNone: () => !mounts[creators.get(b) ?? "p1"].startsWith("dir"),
      onSome: (record) => record.mount === "Clone",
    });
  });

  const workspaceOf = Effect.fnUntraced(function* workspaceOf(b: Box) {
    if (!(yield* isClone(b))) {
      return "NoFiles";
    }

    const there = yield* exists(`${ids.get(b) ?? ""}/workspace`);

    if (moved.has(b)) {
      return there ? "Recreated" : "Moved";
    }

    return there ? "Files" : "NoFiles";
  });

  const dirOf = Effect.fnUntraced(function* dirOf() {
    if (yield* exists(`${root}/d1/keep`)) {
      return "Kept";
    }

    if (yield* exists(`${root}/d1/other`)) {
      return "Replaced";
    }

    return (yield* exists(`${root}/d1`)) ? "Empty" : "Removed";
  });

  const linkedMode = Effect.fnUntraced(function* linkedMode() {
    return yield* onHost(
      Effect.gen(function* modeOf() {
        const fs = yield* FileSystem.FileSystem;

        return (yield* fs.stat(`${root}/linked`)).mode % 0o1000;
      })
    );
  });

  const strays = Effect.fnUntraced(function* strays() {
    const base = `${root}/boxes`;
    const known = new Set(ids.values());

    const folders = yield* onHost(
      Effect.gen(function* listBase() {
        const fs = yield* FileSystem.FileSystem;

        const names = (yield* fs.exists(base))
          ? yield* fs.readDirectory(base)
          : [];

        return names.map((name) => `${base}/${name}`);
      })
    );

    const recordedRoots = isLinux ? yield* rootsRecordedIn(base) : [];

    return Arr.dedupe([...folders, ...recordedRoots]).filter(
      (path) => !known.has(path)
    );
  });

  const hasRecordFile = Effect.fnUntraced(function* hasRecordFile(b: Box) {
    const id = ids.get(b) ?? "";

    return (
      isLinux &&
      ((yield* recorded(b))
        ? Option.isSome(yield* recordedAt(id))
        : yield* exists(recordFileOf(id)))
    );
  });

  const saw = Effect.fnUntraced(function* saw() {
    const seen = new Map<string, unknown>([
      ["dirs[d1]", yield* dirOf()],
      ["mode_changed", (yield* linkedMode()) !== 0o444],
    ]);

    yield* Effect.forEach(
      boxes,
      (b) =>
        Effect.gen(function* each() {
          const used = creators.has(b);

          seen.set(`folder[${b}]`, used ? yield* folderOf(b) : "Unused");

          seen.set(`workspace[${b}]`, used ? yield* workspaceOf(b) : "NoFiles");

          if (isLinux) {
            seen.set(`record_file[${b}]`, used && (yield* hasRecordFile(b)));
          }
        }),
      { concurrency: "unbounded" }
    );

    trace.saw(Record.fromEntries(seen));
  });

  const intact = Effect.fnUntraced(function* intact(b: Box, record: Recorded) {
    return record.mount === "Clone"
      ? (yield* workspaceOf(b)) === "Files"
      : Equal.equals(
          yield* identityOf(record.workspace),
          record.workspaceFolder
        );
  });

  const opens = Effect.fnUntraced(function* opens(p: Prov, b: Box) {
    const record = yield* ownRecord(b);

    if (Option.isNone(record)) {
      return false;
    }

    const agrees =
      JSON.stringify(recOfRecord(record.value)) ===
      JSON.stringify(recOf(mounts[p]));

    return agrees && (yield* intact(b, record.value));
  });

  const resumed = (p: Prov, b: Box, handle: SandboxHandle | null) => {
    if (handle === null) {
      trace.step("resume_null", [p, b]);

      return;
    }

    expect(handle).not.toBe(old.get(key(p, b))?.handle);

    held.set(key(p, b), handle);

    opened.push(handle);

    trace.step("begin_resume", [p, b]);

    trace.step("finish_resume", [p, b]);
  };

  const failCreate = Effect.fnUntraced(function* failCreate(p: Prov, b: Box) {
    trace.step("fail_create", [p, b]);

    const [stray] = yield* strays();

    if (stray !== undefined) {
      ids.set(b, stray);
    }
  });

  const created = (p: Prov, b: Box, handle: SandboxHandle, named: boolean) => {
    ids.set(b, handle.id);

    held.set(key(p, b), handle);

    opened.push(handle);

    if (named) {
      owners.set(p, b);
    }

    trace.step("write_record", [p, b]);

    trace.step("finish_create", [p, b]);
  };

  const createIn = Effect.fnUntraced(function* createIn(
    p: Prov,
    b: Box,
    signal?: AbortSignal
  ) {
    creators.set(b, p);

    trace.step("begin_create", [p, b, false]);

    const handle = yield* Effect.promise(
      async () =>
        await providers[p].create(withSignal({}, signal)).catch(() => {})
    );

    if (handle === undefined) {
      yield* failCreate(p, b);

      return;
    }

    created(p, b, handle, false);
  });

  const dropOwner = Effect.fnUntraced(function* dropOwner(
    p: Prov,
    failed: boolean
  ) {
    const owner = owners.get(p);

    if (owner === undefined) {
      return true;
    }

    closeHeld(p, owner);

    const cannot = yield* cannotRemove(p, owner);

    expect(failed || !cannot).toBeTruthy();

    if (cannot) {
      trace.step("fail_drop_owner", [p]);

      return false;
    }

    owners.delete(p);

    trace.step("drop_owner", [p]);

    return true;
  });

  const cannotRemoveRecord = Effect.fnUntraced(function* cannotRemoveRecord(
    b: Box
  ) {
    return (
      stuckRecords.has(b) &&
      Option.exists(
        yield* recordOfBox(b),
        ({ mount, removeOnDestroy }) => mount === "Direct" || removeOnDestroy
      )
    );
  });

  const cannotRemove = Effect.fnUntraced(function* cannotRemove(
    p: Prov,
    b: Box
  ) {
    if (yield* cannotRemoveRecord(b)) {
      return true;
    }

    if (!(yield* recorded(b))) {
      return false;
    }

    const removesDir = Option.exists(
      yield* recordOfBox(b),
      ({ mount, removeOnDestroy }) => mount === "Direct" && removeOnDestroy
    );

    return stuck.has(b) || (stuckDir && removesDir && (yield* opens(p, b)));
  });

  const snapshot = Effect.fnUntraced(function* snapshot(b: Box) {
    return JSON.stringify([
      yield* folderOf(b),
      yield* workspaceOf(b),
      yield* dirOf(),
      yield* hasRecordFile(b),
    ]);
  });

  const beforeDestroy = Effect.fnUntraced(function* beforeDestroy(
    p: Prov,
    b: Box
  ) {
    const there = yield* recorded(b);

    return {
      cannot: yield* cannotRemove(p, b),
      left: !there && (yield* hasRecordFile(b)),
      there,
    };
  });

  const destroyById = Effect.fnUntraced(function* destroyById(
    p: Prov,
    b: Box,
    { cannot, left, there }: Effect.Success<ReturnType<typeof beforeDestroy>>,
    call: Promise<void>,
    signal?: AbortSignal
  ) {
    const settled = settle(call, signal);

    const before = yield* snapshot(b);

    const { aborted, value } = yield* Effect.promise(async () => await settled);

    const failed = Option.isNone(value);

    expect(failed).toBe(aborted || cannot);

    const acted = !aborted || (yield* snapshot(b)) !== before;

    if ((there || left) && acted) {
      const removal = there ? "destroy_by_id" : "remove_left_record";

      trace.step(cannot ? "fail_destroy_by_id" : removal, [p, b]);
    }

    return failed;
  });

  const restoreWhileDirGoes = (id: string, b: Box) =>
    onHost(
      Effect.gen(function* restore() {
        const fs = yield* FileSystem.FileSystem;

        yield* fs.stat(`${root}/d1/locked`).pipe(
          Effect.repeat({
            schedule: Schedule.spaced("1 millis"),
            until: ({ mode }) => mode % 0o1000 === 0o700,
          })
        );

        yield* fs.rename(id, `${root}/aside-${b}`);

        yield* fs.rename(`${root}/copy-${b}`, id);
      })
    );

  const destroyHandle = async (
    p: Prov,
    b: Box,
    cannot: boolean,
    call: Promise<void>,
    {
      byHandle = false,
      signal,
    }: { byHandle?: boolean; signal?: AbortSignal | undefined } = {}
  ) => {
    const { aborted, value } = await settle(call, signal);

    const failed = Option.isNone(value);

    const handle = held.get(key(p, b));

    expect(failed).toBe(aborted || cannot);

    if (aborted && handle !== undefined && (await isLive(handle))) {
      trace.step("aborted_destroy", [p, b]);

      return failed;
    }

    closeHeld(p, b, byHandle && failed);

    trace.step("begin_destroy", [p, b]);

    if (cannot) {
      trace.step("fail_destroy", [p, b]);

      return failed;
    }

    if (owners.get(p) === b) {
      owners.delete(p);
    }

    trace.step("finish_destroy", [p, b]);

    return failed;
  };

  const onBox = Effect.fnUntraced(function* onBox(b: Box, script: string) {
    const id = ids.get(b) ?? "";

    expect(yield* onWorld(script, [id, root, b])).toBe(0);
  });

  const freeRecord = Effect.fnUntraced(function* freeRecord(b: Box) {
    expect(
      yield* onWorld(native.unlock('"$1"'), [recordFileOf(ids.get(b) ?? "")])
    ).toBe(0);
  });

  const perform = Match.type<typeof Op.Type>().pipe(
    Match.tagsExhaustive({
      create: ({ abort, p }) =>
        Effect.gen(function* create() {
          const b = freeBox();
          const signal = signalFor(abort);

          if (b === undefined || signal?.aborted === true) {
            expect(
              b === undefined ||
                (yield* Effect.promise(
                  async () =>
                    await rejects(providers[p].create(withSignal({}, signal)))
                ))
            ).toBeTruthy();

            return;
          }

          yield* createIn(p, b, signal);
        }),
      createAbortedOnceMade: ({ p }) =>
        Effect.gen(function* createAbortedOnceMade() {
          const b = freeBox();
          const made = new AbortController();

          if (b === undefined) {
            return;
          }

          const stopWatching = yield* abortOnceFolderAppears(
            `${root}/boxes`,
            made
          );

          creators.set(b, p);

          trace.step("begin_create", [p, b, false]);

          yield* Effect.promise(async () => {
            await expect(
              providers[p].create({ signal: made.signal })
            ).rejects.toThrow("the sandbox folder appeared");
          });

          yield* stopWatching;

          yield* failCreate(p, b);

          expect(yield* strays()).toStrictEqual([]);
        }),
      createFailing: ({ p }) =>
        Effect.gen(function* createFailing() {
          const b = freeBox();

          if (b === undefined) {
            return;
          }

          creators.set(b, p);

          trace.step("begin_create", [p, b, false]);

          expect(
            yield* Effect.promise(
              async () => await rejects(failingTwins[p].create({}))
            )
          ).toBeTruthy();

          trace.step("write_record", [p, b]);

          yield* failCreate(p, b);
        }),
      createInDir: ({ p }) =>
        Effect.gen(function* createInDir() {
          if (!mounts[p].startsWith("dir") || (yield* dirOf()) === "Removed") {
            return;
          }

          if (mounts[p] === "dir-keep") {
            const inDir = providerOf(mounts[p], {
              baseDir: `${root}/d1/boxes`,
            });

            const box = yield* Effect.promise(
              async () => await inDir.create({})
            );

            yield* Effect.promise(async () => {
              await expect(box.destroy()).resolves.toBeUndefined();
            });

            return;
          }

          const inDir = [`${root}/d1`, `${root}/d1/boxes`].map((baseDir) =>
            providerOf(mounts[p], { baseDir })
          );

          yield* Effect.promise(async () => {
            await allRefuse(inDir, "choose a baseDir outside dir");
          });

          expect(
            yield* onHost(
              Effect.gen(function* listBoxesInDir() {
                const fs = yield* FileSystem.FileSystem;

                return yield* fs.readDirectory(`${root}/d1/boxes`);
              })
            )
          ).toStrictEqual([]);

          trace.step("refuse_in_dir", [p]);
        }),
      createNamed: ({ abort, p }) =>
        Effect.gen(function* createNamed() {
          const b = freeBox();
          const signal = signalFor(abort);
          const id = `name-${p}`;

          if (b === undefined || signal?.aborted === true) {
            if (signal?.aborted === true) {
              expect(
                yield* Effect.promise(
                  async () => await rejects(providers[p].create({ id, signal }))
                )
              ).toBeTruthy();
            }

            return;
          }

          const { value: made } = yield* Effect.promise(
            async () =>
              await settle(providers[p].create(withSignal({ id }, signal)))
          );

          const handle = Option.getOrUndefined(made);

          if (!(yield* dropOwner(p, handle === undefined))) {
            return;
          }

          if (handle === undefined) {
            return;
          }

          creators.set(b, p);

          trace.step("begin_create", [p, b, true]);

          created(p, b, handle, true);
        }),
      createNamedTwice: ({ p }) =>
        Effect.gen(function* createNamedTwice() {
          const free = boxes.filter((box) => !creators.has(box));
          const id = `name-${p}`;

          const firstStaysStuck = stuckDir && mounts[p] === "dir-remove";

          if (free.length < 2 || owners.has(p) || firstStaysStuck) {
            return;
          }

          const [first, second] = yield* Effect.promise(
            async () =>
              await Promise.all([
                providers[p].create({ id }),
                providers[p].create({ id }),
              ])
          );

          const made = [first, second];

          for (const [at, handle] of made.entries()) {
            const b = free[at];

            if (b !== undefined) {
              yield* dropOwner(p, false);

              creators.set(b, p);

              trace.step("begin_create", [p, b, true]);

              created(p, b, handle, true);
            }
          }

          expect(
            yield* Effect.promise(
              async () => await Promise.all([first, second].map(isLive))
            )
          ).toStrictEqual([false, true]);
        }),
      destroy: ({ abort, b, p }) =>
        Effect.gen(function* destroy() {
          const id = ids.get(b);
          const signal = signalFor(abort);
          const handle = held.get(key(p, b));

          if (id === undefined) {
            return;
          }

          if (signal?.aborted === true) {
            expect(
              yield* Effect.promise(
                async () => await rejects(providers[p].destroy({ id, signal }))
              )
            ).toBeTruthy();

            if (handle !== undefined) {
              trace.step("aborted_destroy", [p, b]);
            }

            return;
          }

          const before = yield* beforeDestroy(p, b);

          if (handle === undefined) {
            yield* destroyById(
              p,
              b,
              before,
              providers[p].destroy(withSignal({ id }, signal)),
              signal
            );

            return;
          }

          yield* Effect.promise(async () => {
            await destroyHandle(
              p,
              b,
              before.cannot,
              providers[p].destroy(withSignal({ id }, signal)),
              { signal }
            );
          });
        }),
      destroyThenResume: ({ b, p }) =>
        Effect.gen(function* destroyThenResume() {
          const id = ids.get(b) ?? "";
          const handle = held.get(key(p, b));

          if (handle === undefined || (yield* cannotRemove(p, b))) {
            return;
          }

          const [, again] = yield* Effect.promise(
            async () =>
              await Promise.all([
                destroyHandle(p, b, false, handle.destroy(), {
                  byHandle: true,
                }),
                providers[p].resume({ id }),
              ])
          );

          resumed(p, b, again);
        }),
      destroyOld: ({ b, p }) =>
        Effect.promise(async () => {
          const earlier = old.get(key(p, b));
          const newer = held.get(key(p, b));

          if (earlier === undefined || newer === undefined) {
            return;
          }

          const wasLive = await isLive(newer);

          await expect(rejects(earlier.handle.destroy())).resolves.toBe(
            earlier.failed
          );

          await expect(isLive(newer)).resolves.toBe(wasLive);

          trace.step("destroy_old_handle", [p, b]);
        }),
      destroyGone: ({ b, p }) =>
        Effect.gen(function* destroyGone() {
          const earlier = old.get(key(p, b));

          if (
            earlier === undefined ||
            held.has(key(p, b)) ||
            (yield* folderOf(b)) !== "Gone" ||
            (yield* cannotRemoveRecord(b))
          ) {
            return;
          }

          yield* Effect.promise(async () => {
            await expect(earlier.handle.destroy()).resolves.toBeUndefined();
          });

          trace.step("destroy_removed_handle", [p, b]);
        }),
      destroyRestored: ({ b, p }) =>
        Effect.gen(function* destroyRestored() {
          const id = ids.get(b) ?? "";
          const handle = held.get(key(p, b));

          const removesDir = Option.exists(
            yield* ownRecord(b),
            ({ mount, removeOnDestroy }) =>
              mount === "Direct" && removeOnDestroy
          );

          if (
            handle === undefined ||
            !removesDir ||
            !(yield* opens(p, b)) ||
            (yield* cannotRemove(p, b))
          ) {
            return;
          }

          yield* onBox(
            b,
            `mkdir -p "$2/d1/${"locked/".repeat(lockedFolders)}" && find "$2/d1/locked" -depth -exec chmod 500 {} + && cp -pR "$1" "$2/copy-$3" && echo theirs > "$2/copy-$3/restored"`
          );

          const restoring = restoreWhileDirGoes(id, b);

          expect(
            yield* Effect.all(
              [
                restoring,
                Effect.promise(async () => {
                  await handle.destroy();
                }),
              ],
              { concurrency: "unbounded" }
            )
          ).toBeDefined();

          expect(yield* exists(`${id}/restored`)).toBeTruthy();

          closeHeld(p, b);

          if (owners.get(p) === b) {
            owners.delete(p);
          }

          trace.step("begin_destroy", [p, b]);

          trace.step("destroy_restored", [p, b]);
        }),
      destroyWaiters: ({ b, p }) =>
        Effect.gen(function* destroyWaiters() {
          const id = ids.get(b) ?? "";
          const handle = held.get(key(p, b));

          if (handle === undefined) {
            return;
          }

          const cannot = yield* cannotRemove(p, b);

          const [first, ...waiters] = [
            handle.destroy(),
            providers[p].destroy({ id }),
            handle.destroy(),
          ];

          const outcomes = [
            yield* Effect.promise(
              async () =>
                await destroyHandle(p, b, cannot, first ?? Promise.resolve(), {
                  byHandle: true,
                })
            ),
          ];

          const after = yield* beforeDestroy(p, b);

          for (const waiter of waiters) {
            outcomes.push(yield* destroyById(p, b, after, waiter));
          }

          expect(new Set(outcomes).size).toBe(1);
        }),
      linkFile: ({ b }) =>
        Effect.gen(function* linkFile() {
          if (!(yield* recorded(b))) {
            return;
          }

          yield* onBox(
            b,
            'mkdir -p "$1/home" && { [ -e "$1/home/linked-$3" ] || ln "$2/linked" "$1/home/linked-$3"; }'
          );

          trace.step("link_file", [b]);
        }),
      lock: ({ b, p }) =>
        Effect.gen(function* lock() {
          const handle = held.get(key(p, b));

          if (handle === undefined || (yield* folderOf(b)) === "Gone") {
            return;
          }

          const { exitCode } = yield* Effect.promise(
            async () =>
              await handle.process.exec(
                `[ -d "$HOME/locked" ] || { mkdir "$HOME/locked" && : > "$HOME/locked/file" && ${native.lockFully('"$HOME/locked/file"')} && chmod 555 "$HOME/locked"; }`
              )
          );

          expect(exitCode).toBe(0);

          trace.step("lock", [p, b]);
        }),
      move: ({ b }) =>
        Effect.gen(function* move() {
          const id = ids.get(b) ?? "";

          if ((yield* workspaceOf(b)) !== "Files" || !(yield* exists(id))) {
            return;
          }

          yield* onBox(b, 'mv "$1/workspace" "$2/moved-$3"');

          moved.add(b);

          trace.step("move_workspace", [b]);
        }),
      replaceDir: () =>
        Effect.gen(function* replaceDir() {
          if ((yield* dirOf()) !== "Kept") {
            return;
          }

          replaced += 1;

          stuckDir = false;

          yield* onWorld(
            'mv "$1/d1" "$1/d1-$2" && mkdir "$1/d1" && echo theirs > "$1/d1/other"',
            [root, `${replaced}`]
          );

          trace.step("replace_dir", ["d1"]);
        }),
      recreateDir: () =>
        Effect.gen(function* recreateDir() {
          if ((yield* dirOf()) !== "Kept" || stuckDir) {
            return;
          }

          const before = yield* deviceAndInode(`${root}/d1`);

          yield* onWorld(
            'rm -rf "$1/d1" && mkdir "$1/d1" && echo theirs > "$1/d1/other"',
            [root]
          );

          trace.step("recreate_dir", [
            "d1",
            (yield* deviceAndInode(`${root}/d1`)) === before,
          ]);
        }),
      resume: ({ abort, b, p }) =>
        Effect.gen(function* resume() {
          const id = ids.get(b);
          const signal = signalFor(abort);
          const handle = held.get(key(p, b));

          if (id === undefined) {
            return;
          }

          if (signal?.aborted === true) {
            expect(
              yield* Effect.promise(
                async () => await rejects(providers[p].resume({ id, signal }))
              )
            ).toBeTruthy();

            if (handle !== undefined) {
              trace.step("aborted_resume", [p, b]);
            }

            return;
          }

          const expected = (yield* opens(p, b)) ? handle : null;

          const { aborted, value } = yield* Effect.promise(
            async () =>
              await settle(
                providers[p].resume(withSignal({ id }, signal)),
                signal
              )
          );

          expect(Option.isNone(value)).toBe(aborted);

          if (handle === undefined) {
            if (Option.isSome(value)) {
              resumed(p, b, value.value);
            }

            return;
          }

          if (Option.isNone(value)) {
            trace.step("aborted_resume", [p, b]);

            return;
          }

          expect(value.value).toBe(expected);

          trace.step(expected === null ? "resume_held_null" : "resume_held", [
            p,
            b,
          ]);
        }),
      resumeFailing: ({ b, p }) =>
        Effect.gen(function* resumeFailing() {
          const id = ids.get(b);

          if (id === undefined || held.has(key(p, b))) {
            return;
          }

          const willOpen = yield* opens(p, b);

          const failed = yield* Effect.promise(
            async () => await rejects(failingTwins[p].resume({ id }))
          );

          expect(failed).toBe(willOpen);

          for (const action of failed
            ? ["begin_resume", "fail_resume"]
            : ["resume_null"]) {
            trace.step(action, [p, b]);
          }
        }),
      stick: ({ b }) =>
        Effect.gen(function* stick() {
          if (!(yield* recorded(b)) || stuck.has(b)) {
            return;
          }

          yield* onBox(
            b,
            `mkdir -p "$1/home" && : > "$1/home/stuck" && ${native.stick('"$1/home/stuck"')}`
          );

          stuck.add(b);

          trace.step("stick", [b]);
        }),
      stickRecord: ({ b }) =>
        Effect.gen(function* stickRecord() {
          if (!isLinux || !(yield* recorded(b)) || stuckRecords.has(b)) {
            return;
          }

          expect(
            yield* onWorld(native.lock('"$1"'), [
              recordFileOf(ids.get(b) ?? ""),
            ])
          ).toBe(0);

          stuckRecords.add(b);

          trace.step("stick_record", [b]);
        }),
      unstickRecord: ({ b }) =>
        Effect.gen(function* unstickRecord() {
          if (!stuckRecords.has(b)) {
            return;
          }

          yield* freeRecord(b);

          stuckRecords.delete(b);

          trace.step("unstick_record", [b]);
        }),
      stickDir: () =>
        Effect.gen(function* stickDir() {
          if ((yield* dirOf()) === "Removed" || stuckDir) {
            return;
          }

          yield* onWorld(
            `: > "$1/d1/stuck" && ${native.lock('"$1/d1/stuck"')}`,
            [root]
          );

          stuckDir = true;

          trace.step("stick_dir", ["d1"]);
        }),
      unstick: ({ b }) =>
        Effect.gen(function* unstick() {
          if (!stuck.has(b)) {
            return;
          }

          yield* onBox(b, native.unlock('"$1/home/stuck"'));

          stuck.delete(b);

          trace.step("unstick", [b]);
        }),
      unstickDir: () =>
        Effect.gen(function* unstickDir() {
          if (!stuckDir) {
            return;
          }

          yield* onWorld(native.unlock('"$1/d1/stuck"'), [root]);

          stuckDir = false;

          trace.step("unstick_dir", ["d1"]);
        }),
    })
  );

  const run = Effect.fnUntraced(function* run(op: typeof Op.Type) {
    yield* perform(op);

    yield* saw();
  });

  return {
    close: () =>
      Effect.gen(function* close() {
        yield* onWorld(native.unlock('"$1"'), [root]);

        yield* Effect.forEach(stuckRecords, freeRecord, {
          concurrency: "unbounded",
          discard: true,
        });

        yield* Effect.forEach(opened, destroyQuietly, {
          concurrency: "unbounded",
          discard: true,
        });
      }),
    run,
    trace,
  };
};

const runAgainstSpec = Effect.fnUntraced(function* runAgainstSpec({
  ops,
  options,
}: typeof Run.Type) {
  const root = yield* createWorld();

  const world = observe(root, options);

  yield* Effect.addFinalizer(() => world.close().pipe(Effect.orDie));

  yield* Effect.forEach(ops, world.run, { discard: true });

  return yield* traceOutcome(world.trace);
}, Effect.scoped);

const matches = { kind: "matches" };

const parts = 8;

const runsPerPart = 1;

const onlyWithRecordOutsideTheFolder = [
  "Life::stick_record",
  "Life::unstick_record",
  "Life::remove_left_record",
];

describe.skipIf(!isSupported)(
  "the folders of sandboxes against spec/sandbox_native/folders.spock",
  () => {
    afterAll(() => {
      const { leafActions } = coverage.snapshot();

      const exempt = new Set([
        "Life::resume_closing",
        "Life::join_destroy",
        ...(isLinux ? [] : onlyWithRecordOutsideTheFolder),
      ]);

      coverage.assertCoverage({
        requireActions: leafActions.filter((name) => !exempt.has(name)),
      });
    });

    it.live(
      "keeps a sandbox whose call aborted, and removes a read-only folder",
      Effect.fnUntraced(function* keepsASandboxWhose() {
        expect(
          yield* runAgainstSpec({
            ops: [
              Op.cases.create.make({ abort: "none", p: "p1" }),
              Op.cases.lock.make({ b: "b1", p: "p1" }),
              Op.cases.resume.make({ abort: "before", b: "b1", p: "p1" }),
              Op.cases.destroy.make({ abort: "before", b: "b1", p: "p1" }),
              Op.cases.destroy.make({ abort: "none", b: "b1", p: "p1" }),
            ],
            options: { p1: "clone-keep", p2: "dir-remove" },
          })
        ).toStrictEqual(matches);
      })
    );

    it.live(
      "leaves a resumed sandbox alone when its old handle is destroyed again",
      Effect.fnUntraced(function* leavesAResumedSandbox() {
        expect(
          yield* runAgainstSpec({
            ops: [
              Op.cases.create.make({ abort: "none", p: "p1" }),
              Op.cases.destroyThenResume.make({ b: "b1", p: "p1" }),
              Op.cases.destroyOld.make({ b: "b1", p: "p1" }),
              Op.cases.destroy.make({ abort: "none", b: "b1", p: "p1" }),
            ],
            options: { p1: "clone-keep", p2: "dir-remove" },
          })
        ).toStrictEqual(matches);
      })
    );

    it.live(
      "keeps another project and a workspace moved away",
      Effect.fnUntraced(function* keepsAnotherProjectAnd() {
        expect(
          yield* runAgainstSpec({
            ops: [
              Op.cases.create.make({ abort: "none", p: "p1" }),
              Op.cases.resume.make({ abort: "none", b: "b1", p: "p2" }),
              Op.cases.destroy.make({ abort: "none", b: "b1", p: "p2" }),
              Op.cases.destroy.make({ abort: "none", b: "b1", p: "p1" }),
              Op.cases.resumeFailing.make({ b: "b1", p: "p1" }),
              Op.cases.resume.make({ abort: "none", b: "b1", p: "p1" }),
              Op.cases.destroy.make({ abort: "none", b: "b1", p: "p1" }),
              Op.cases.move.make({ b: "b1" }),
              Op.cases.resume.make({ abort: "none", b: "b1", p: "p1" }),
              Op.cases.createFailing.make({ p: "p2" }),
            ],
            options: { p1: "clone-keep", p2: "dir-remove" },
          })
        ).toStrictEqual(matches);
      })
    );

    it.live(
      "removes dir with removeOnDestroy only through destroy(), never through a create() that fails",
      Effect.fnUntraced(function* removesDirWithRemoveondestroy() {
        expect(
          yield* runAgainstSpec({
            ops: [
              Op.cases.createFailing.make({ p: "p1" }),
              Op.cases.create.make({ abort: "none", p: "p1" }),
              Op.cases.lock.make({ b: "b2", p: "p1" }),
              Op.cases.destroy.make({ abort: "none", b: "b2", p: "p1" }),
            ],
            options: { p1: "dir-remove", p2: "clone-keep" },
          })
        ).toStrictEqual(matches);
      })
    );

    it.live(
      "rejects a create() whose signal aborts once the folder is there, and removes that folder",
      Effect.fnUntraced(function* rejectsACreateWhose() {
        expect(
          yield* runAgainstSpec({
            ops: [
              Op.cases.createAbortedOnceMade.make({ p: "p1" }),
              Op.cases.createAbortedOnceMade.make({ p: "p2" }),
            ],
            options: { p1: "clone-remove", p2: "dir-keep" },
          })
        ).toStrictEqual(matches);
      })
    );

    it.live(
      "keeps another folder that the user put where dir was, removes its own sandbox folders, and ends a destroy() whose signal aborts on the way",
      Effect.fnUntraced(function* keepsAnotherFolderThat() {
        expect(
          yield* runAgainstSpec({
            ops: [
              Op.cases.create.make({ abort: "none", p: "p1" }),
              Op.cases.replaceDir.make({}),
              Op.cases.resume.make({ abort: "none", b: "b1", p: "p2" }),
              Op.cases.destroy.make({ abort: "none", b: "b1", p: "p2" }),
              Op.cases.create.make({ abort: "none", p: "p1" }),
              Op.cases.destroy.make({ abort: "during", b: "b2", p: "p1" }),
            ],
            options: { p1: "dir-remove", p2: "dir-remove" },
          })
        ).toStrictEqual(matches);
      })
    );

    it.live(
      "keeps the folder that the user made again at the path of dir",
      Effect.fnUntraced(function* keepsTheFolderThat() {
        expect(
          yield* runAgainstSpec({
            ops: [
              Op.cases.create.make({ abort: "none", p: "p1" }),
              Op.cases.recreateDir.make({}),
              Op.cases.resume.make({ abort: "none", b: "b1", p: "p2" }),
              Op.cases.destroy.make({ abort: "none", b: "b1", p: "p2" }),
            ],
            options: { p1: "dir-remove", p2: "dir-remove" },
          })
        ).toStrictEqual(matches);
      })
    );

    it.live(
      "gives every waiting destroy() the result of its own removal, also once resume() handed back a newer handle, and retries a removal that failed",
      Effect.fnUntraced(function* givesEveryWaitingDestroy() {
        expect(
          yield* runAgainstSpec({
            ops: [
              Op.cases.createNamed.make({ abort: "none", p: "p1" }),
              Op.cases.linkFile.make({ b: "b1" }),
              Op.cases.stick.make({ b: "b1" }),
              Op.cases.destroyWaiters.make({ b: "b1", p: "p1" }),
              Op.cases.resume.make({ abort: "none", b: "b1", p: "p1" }),
              Op.cases.destroyOld.make({ b: "b1", p: "p1" }),
              Op.cases.createNamed.make({ abort: "none", p: "p1" }),
              Op.cases.unstick.make({ b: "b1" }),
              Op.cases.createNamed.make({ abort: "none", p: "p1" }),
              Op.cases.destroyWaiters.make({ b: "b2", p: "p1" }),
            ],
            options: { p1: "clone-keep", p2: "dir-keep" },
          })
        ).toStrictEqual(matches);
      })
    );

    it.live(
      "resolves resume() with null for a held sandbox once the user replaced dir, as a resume() in a new process does",
      Effect.fnUntraced(function* resolvesResumeWithNull() {
        expect(
          yield* runAgainstSpec({
            ops: [
              Op.cases.create.make({ abort: "none", p: "p1" }),
              Op.cases.resume.make({ abort: "none", b: "b1", p: "p1" }),
              Op.cases.replaceDir.make({}),
              Op.cases.resume.make({ abort: "none", b: "b1", p: "p1" }),
              Op.cases.resume.make({ abort: "none", b: "b1", p: "p2" }),
            ],
            options: { p1: "dir-keep", p2: "dir-keep" },
          })
        ).toStrictEqual(matches);
      })
    );

    it.live(
      "keeps the record while a file in dir stops destroy(), so every waiting destroy() fails alike and a later one removes dir",
      Effect.fnUntraced(function* keepsTheRecordWhile() {
        expect(
          yield* runAgainstSpec({
            ops: [
              Op.cases.create.make({ abort: "none", p: "p1" }),
              Op.cases.stickDir.make({}),
              Op.cases.destroyWaiters.make({ b: "b1", p: "p1" }),
              Op.cases.destroy.make({ abort: "none", b: "b1", p: "p2" }),
              Op.cases.unstickDir.make({}),
              Op.cases.destroy.make({ abort: "none", b: "b1", p: "p1" }),
            ],
            options: { p1: "dir-remove", p2: "dir-remove" },
          })
        ).toStrictEqual(matches);
      })
    );

    it.live(
      "resolves a handle's destroy() that failed once a later destroy() removed the sandbox's folders",
      Effect.fnUntraced(function* resolvesAHandleS() {
        expect(
          yield* runAgainstSpec({
            ops: [
              Op.cases.create.make({ abort: "none", p: "p1" }),
              Op.cases.stick.make({ b: "b1" }),
              Op.cases.destroyWaiters.make({ b: "b1", p: "p1" }),
              Op.cases.unstick.make({ b: "b1" }),
              Op.cases.destroy.make({ abort: "none", b: "b1", p: "p1" }),
              Op.cases.destroyGone.make({ b: "b1", p: "p1" }),
            ],
            options: { p1: "clone-remove", p2: "dir-keep" },
          })
        ).toStrictEqual(matches);
      })
    );

    it.live(
      "leaves a copy of the sandbox folder that the user puts at its path while destroy() removes dir",
      Effect.fnUntraced(function* leavesACopyOf() {
        expect(
          yield* runAgainstSpec({
            ops: [
              Op.cases.create.make({ abort: "none", p: "p1" }),
              Op.cases.destroyRestored.make({ b: "b1", p: "p1" }),
              Op.cases.resume.make({ abort: "none", b: "b1", p: "p1" }),
              Op.cases.destroy.make({ abort: "none", b: "b1", p: "p1" }),
              Op.cases.destroyGone.make({ b: "b1", p: "p1" }),
            ],
            options: { p1: "dir-remove", p2: "dir-remove" },
          })
        ).toStrictEqual(matches);
      })
    );

    for (const { later, op } of [
      {
        later: "the handle",
        op: Op.cases.destroyGone.make({ b: "b1", p: "p1" }),
      },
      {
        later: "the id",
        op: Op.cases.destroy.make({ abort: "none", b: "b1", p: "p1" }),
      },
      {
        later: "another provider",
        op: Op.cases.destroy.make({ abort: "none", b: "b1", p: "p2" }),
      },
      {
        later: "a new create()",
        op: Op.cases.createNamed.make({ abort: "none", p: "p1" }),
      },
    ] satisfies readonly {
      readonly later: string;
      readonly op: typeof Op.Type;
    }[]) {
      it.live.skipIf(!isLinux)(
        `rejects every destroy() and create() of the id while the record outside the folder cannot be removed, and removes it later through ${later}`,
        Effect.fnUntraced(function* rejectsWhileRecordIsStuck() {
          expect(
            yield* runAgainstSpec({
              ops: [
                Op.cases.createNamed.make({ abort: "none", p: "p1" }),
                Op.cases.stickRecord.make({ b: "b1" }),
                Op.cases.destroyWaiters.make({ b: "b1", p: "p1" }),
                Op.cases.createNamed.make({ abort: "none", p: "p1" }),
                Op.cases.resume.make({ abort: "none", b: "b1", p: "p2" }),
                Op.cases.destroy.make({ abort: "none", b: "b1", p: "p2" }),
                Op.cases.unstickRecord.make({ b: "b1" }),
                op,
              ],
              options: { p1: "dir-keep", p2: "clone-remove" },
            })
          ).toStrictEqual(matches);
        })
      );
    }

    it.live(
      "refuses a create() whose baseDir is dir or lies in it when destroy() removes dir, makes nothing there, and makes dir again once destroy() removed it",
      Effect.fnUntraced(function* refusesACreateWhose() {
        expect(
          yield* runAgainstSpec({
            ops: [
              Op.cases.createInDir.make({ p: "p1" }),
              Op.cases.createInDir.make({ p: "p2" }),
              Op.cases.create.make({ abort: "none", p: "p1" }),
              Op.cases.destroy.make({ abort: "none", b: "b1", p: "p1" }),
              Op.cases.create.make({ abort: "none", p: "p1" }),
              Op.cases.destroy.make({ abort: "none", b: "b2", p: "p1" }),
            ],
            options: { p1: "dir-remove", p2: "dir-keep" },
          })
        ).toStrictEqual(matches);
      })
    );

    it.live(
      "keeps one live sandbox per create() id when two calls race",
      Effect.fnUntraced(function* keepsOneLiveSandbox() {
        expect(
          yield* runAgainstSpec({
            ops: [
              Op.cases.createNamedTwice.make({ p: "p2" }),
              Op.cases.createNamed.make({ abort: "before", p: "p2" }),
              Op.cases.destroy.make({ abort: "none", b: "b2", p: "p2" }),
            ],
            options: { p1: "clone-keep", p2: "clone-remove" },
          })
        ).toStrictEqual(matches);
      })
    );

    for (const part of Array.from({ length: parts }, (_, index) => index + 1)) {
      it.live.prop(
        `keeps every run of create(), resume() and destroy() with aborts, failures and racing calls within the spec, part ${part} of ${parts}`,
        [Run],
        ([input]) =>
          runAgainstSpec(input).pipe(
            Effect.map((outcome) => outcome.kind === "matches")
          ),
        { arbitrary: { runs: runsPerPart } }
      );
    }
  }
);
