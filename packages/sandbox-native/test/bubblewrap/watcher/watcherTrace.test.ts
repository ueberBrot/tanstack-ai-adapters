import { afterAll, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import { createCoverageTracker, createTrace } from "vitest-spock";
import { runSpockTrace } from "vitest-spock/node";

import { isLinux } from "../../platform.test-utils.ts";
import { runtimes } from "../../runtimes.test-utils.ts";
import { ready, run, runTest, watchWith } from "./watcher.test-utils.ts";

const watchedInodes = Effect.fnUntraced(function* inotifyWatchesOf(
  pid: number
) {
  const fs = yield* FileSystem.FileSystem;
  const fds = yield* fs.readDirectory(`/proc/${pid}/fdinfo`);

  const texts = yield* Effect.all(
    fds.map((fd) =>
      fs
        .readFileString(`/proc/${pid}/fdinfo/${fd}`)
        .pipe(Effect.orElseSucceed(() => ""))
    )
  );

  return new Set(
    texts.flatMap((text) =>
      [...text.matchAll(/^inotify .* ino:(?<ino>[0-9a-f]+) /gmu)].map(
        ({ groups }) => Number.parseInt(groups?.["ino"] ?? "", 16)
      )
    )
  );
});

const inodeOf = Effect.fnUntraced(function* inodeAt(path: string) {
  const fs = yield* FileSystem.FileSystem;
  const { ino } = yield* fs.stat(path);

  return Number(Option.getOrThrow(ino));
});

const hasInOrder = <A>(
  items: readonly A[],
  steps: readonly ((item: A) => boolean)[]
) => {
  let next = 0;

  for (const item of items) {
    if (steps[next]?.(item) === true) {
      next += 1;
    }
  }

  return next === steps.length;
};

const repository = new URL("../../../../..", import.meta.url).pathname;

const coverage = createCoverageTracker();

const places = ["Top", "Mid", "Low", "Bot"] as const;

type SpecPlace = (typeof places)[number];

const changeKinds = [
  "bar",
  "link",
  "lock",
  "make",
  "remove",
  "touch",
  "unbar",
  "unlock",
] as const;

type SpecChange = readonly [(typeof changeKinds)[number], SpecPlace];

type Entry = "Link" | "Missing" | { readonly Dir: number };

const pathOf = {
  Bot: "root/out/out/in",
  Low: "root/out/out",
  Mid: "root/out",
  Top: "root",
};

const isFolder = (entry: Entry | undefined) =>
  entry !== undefined && entry !== "Link" && entry !== "Missing";

const below: Record<SpecPlace, readonly SpecPlace[]> = {
  Bot: [],
  Low: ["Bot"],
  Mid: ["Low", "Bot"],
  Top: ["Mid", "Low", "Bot"],
};

type StartPlace = Exclude<SpecPlace, "Top">;

const changeScriptOf = ([kind, place]: SpecChange) => {
  const path = pathOf[place];

  const scripts = {
    bar: `chmod 644 ${path}`,
    link: `rm -rf ${path} && ln -sT "$1/outside" ${path}`,
    lock: `chmod 311 ${path}`,
    make: `mkdir ${path}`,
    remove: `rm -rf ${path}`,
    touch: `touch ${path}`,
    unbar: `chmod 755 ${path}`,
    unlock: `chmod 755 ${path}`,
  };

  return `cd "$1" && ${scripts[kind]}`;
};

const againstWatcherSpec = Effect.fnUntraced(function* replay(
  command: string,
  start: readonly StartPlace[],
  changes: readonly SpecChange[],
  paused: number
) {
  const fs = yield* FileSystem.FileSystem;
  const folder = yield* fs.makeTempDirectoryScoped();

  yield* Effect.addFinalizer(() =>
    Effect.ignore(run('chmod -R u+rwx "$1"', folder))
  );

  yield* run(
    `cd "$1" && mkdir outside root ${start.map((place) => pathOf[place]).join(" ")}`,
    folder
  );

  const entries = new Map<SpecPlace, Entry>(
    places.map((place) => [
      place,
      place === "Top" || start.includes(place) ? { Dir: 0 } : "Missing",
    ])
  );

  const made = new Map<SpecPlace, number>(places.map((place) => [place, 0]));

  const readable = new Map<SpecPlace, boolean>(
    places.map((place) => [place, true])
  );

  const passable = new Map<SpecPlace, boolean>(
    places.map((place) => [place, true])
  );

  const watching = yield* watchWith([command], `${folder}/root`, 1);

  const outside = yield* inodeOf(`${folder}/outside`);

  const inodes = new Map<SpecPlace, number>();

  const keepInodes = Effect.fnUntraced(function* statPlaces() {
    for (const place of ["Mid", "Low", "Bot"] as const) {
      if (isFolder(entries.get(place))) {
        const inode = yield* Effect.option(
          inodeOf(`${folder}/${pathOf[place]}`)
        );

        if (Option.isSome(inode)) {
          inodes.set(place, inode.value);
        }
      }
    }
  });

  yield* keepInodes();

  let syncs = 0;

  const observe = Effect.fnUntraced(function* observeWatcher() {
    syncs += 1;

    yield* Effect.ignore(run(`touch "$1/root/.sync-${syncs}"`, folder));

    const ended = yield* watching.until(`.sync-${syncs}`).pipe(
      Effect.as(false),
      Effect.catch(() => watching.exitCode.pipe(Effect.as(true))),
      Effect.timeout("2 seconds")
    );

    const watched = ended
      ? new Set<number>()
      : yield* watchedInodes(watching.pid);

    const followed: SpecPlace[] = [];

    for (const place of ["Mid", "Low", "Bot"] as const) {
      const inode = inodes.get(place);

      if (
        !ended &&
        isFolder(entries.get(place)) &&
        inode !== undefined &&
        watched.has(inode)
      ) {
        followed.push(place);
      }
    }

    return {
      ended,
      followed,
      outside: watched.has(outside),
      pending: [],
    };
  });

  const files = () => ({
    fs: places.map((place) => [place, entries.get(place)]),
    passable: places.map((place) => [place, passable.get(place)]),
    readable: places.map((place) => [place, readable.get(place)]),
  });

  yield* watching.until(ready);

  const trace = createTrace({ ...files(), ...(yield* observe()) });

  for (const [at, change] of changes.entries()) {
    const [kind, place] = change;

    if (at === 0 && paused > 0) {
      process.kill(watching.pid, "SIGSTOP");
    }

    if (kind === "remove" || kind === "link") {
      for (const under of below[place]) {
        entries.set(under, "Missing");
      }
    }

    if (kind === "make") {
      made.set(place, (made.get(place) ?? 0) + 1);

      readable.set(place, true);

      passable.set(place, true);
    }

    const entry: Entry | undefined = {
      bar: entries.get(place),
      link: "Link" as const,
      lock: entries.get(place),
      make: { Dir: made.get(place) ?? 0 },
      remove: "Missing" as const,
      touch: entries.get(place),
      unbar: entries.get(place),
      unlock: entries.get(place),
    }[kind];

    entries.set(place, entry ?? "Missing");

    if (kind === "lock" || kind === "unlock") {
      readable.set(place, kind === "unlock");
    }

    if (kind === "bar" || kind === "unbar") {
      passable.set(place, kind === "unbar");
    }

    yield* run(changeScriptOf(change), folder);

    yield* keepInodes();

    trace.step(kind, [place], files());

    if (at + 1 === paused) {
      process.kill(watching.pid, "SIGCONT");
    }

    if (at + 1 >= paused) {
      trace.saw(yield* observe());
    }
  }

  return trace;
});

const matchedChanges: (readonly SpecChange[])[] = [];

const isChange =
  (kind: SpecChange[0], place?: SpecPlace) =>
  ([changed, at]: SpecChange) =>
    changed === kind && (place === undefined || at === place);

const requiredPaths = [
  {
    name: "a make while its root is locked, and then the unlock",
    steps: [
      isChange("lock", "Top"),
      isChange("make"),
      isChange("unlock", "Top"),
    ],
  },
  {
    name: "a make below a folder barred before the make's event is handled, and then the unbar",
    steps: [
      isChange("make", "Bot"),
      isChange("bar", "Mid"),
      isChange("unbar", "Mid"),
    ],
  },
];

const checkAgainstWatcherSpec = async (
  model: string,
  trace: Effect.Success<ReturnType<typeof againstWatcherSpec>>
) => {
  const { outcome, ...report } = await runSpockTrace(
    {
      model,
      ndjson: trace.toNdjson(),
      spec: "spec/sandbox_native/watcher.spock",
    },
    { rootDir: repository }
  );

  coverage.record({ ...report, outcome }, trace.lines());

  return outcome;
};

describe.skipIf(!isLinux)(
  "the watcher program against spec/sandbox_native/watcher.spock",
  () => {
    afterAll(() => {
      coverage.assertCoverage({
        requireActions: [
          "make",
          "remove",
          "link",
          "lock",
          "unlock",
          "touch",
          "bar",
          "unbar",
        ],
      });

      for (const { name, steps } of requiredPaths) {
        if (!matchedChanges.some((changes) => hasInOrder(changes, steps))) {
          throw new Error(`no matched watcher trace has ${name}`);
        }
      }
    });

    describe.each(
      runtimes.map((runtime) => ({
        ...runtime,
        model: runtime.name === "Bun" ? "on_bun" : "watcher",
      }))
    )("run by $name", ({ command, model }) => {
      it.live.each<{
        readonly changes: readonly SpecChange[];
        readonly name: string;
        readonly paused?: number;
        readonly start: readonly StartPlace[];
      }>([
        {
          changes: [
            ["lock", "Top"],
            ["make", "Mid"],
            ["unlock", "Top"],
            ["touch", "Mid"],
          ],
          name: "follows a folder made while it could not read its root",
          start: [],
        },
        {
          changes: [
            ["link", "Mid"],
            ["remove", "Mid"],
            ["make", "Mid"],
            ["make", "Low"],
          ],
          name: "drops a folder swapped for a link and follows the next one",
          start: ["Mid", "Low"],
        },
        {
          changes: [
            ["lock", "Mid"],
            ["touch", "Low"],
            ["unlock", "Mid"],
            ["touch", "Top"],
          ],
          name: "keeps a folder it cannot read with the folder in it, and goes on once it can be read",
          start: ["Mid", "Low"],
        },
        {
          changes: [
            ["lock", "Top"],
            ["touch", "Mid"],
            ["unlock", "Top"],
            ["touch", "Low"],
          ],
          name: "keeps a folder while it cannot reach the folder above it",
          start: ["Mid", "Low"],
        },
        {
          changes: [
            ["make", "Low"],
            ["remove", "Low"],
            ["make", "Low"],
            ["remove", "Top"],
          ],
          name: "follows an entry named like its folder, and ends with its root",
          start: ["Mid"],
        },
        {
          changes: [
            ["lock", "Mid"],
            ["make", "Low"],
            ["unlock", "Mid"],
            ["lock", "Low"],
          ],
          name: "follows a folder made in a folder it could not read",
          start: ["Mid"],
        },
        {
          changes: [
            ["lock", "Top"],
            ["remove", "Low"],
            ["make", "Low"],
            ["unlock", "Top"],
          ],
          name: "follows a folder made again below its root while it could not reach the folder above it",
          start: ["Mid", "Low"],
        },
        {
          changes: [
            ["remove", "Bot"],
            ["make", "Bot"],
            ["lock", "Mid"],
            ["unlock", "Mid"],
          ],
          name: "follows a folder made again below a folder locked before the event came",
          paused: 3,
          start: ["Mid", "Low", "Bot"],
        },
        {
          changes: [
            ["remove", "Bot"],
            ["make", "Bot"],
            ["bar", "Mid"],
            ["unbar", "Mid"],
          ],
          name: "follows a folder made again below a folder barred before the event came",
          paused: 3,
          start: ["Mid", "Low", "Bot"],
        },
        {
          changes: [
            ["touch", "Low"],
            ["bar", "Mid"],
            ["unbar", "Mid"],
            ["touch", "Bot"],
          ],
          name: "keeps a folder below a folder barred before the event about it came",
          paused: 2,
          start: ["Mid", "Low", "Bot"],
        },
        {
          changes: [
            ["make", "Mid"],
            ["make", "Low"],
            ["bar", "Mid"],
            ["unbar", "Mid"],
          ],
          name: "follows a folder in a new folder barred before it could be read",
          paused: 3,
          start: [],
        },
      ])(
        "$name",
        Effect.fnUntraced(function* test({ changes, paused = 0, start }) {
          const trace = yield* runTest(
            againstWatcherSpec(command, start, changes, paused)
          );

          const outcome = yield* Effect.promise(
            async () => await checkAgainstWatcherSpec(model, trace)
          );

          if (outcome.kind === "matches") {
            matchedChanges.push(changes);
          }

          expect(outcome).toStrictEqual({ kind: "matches" });
        })
      );
    });
  }
);
