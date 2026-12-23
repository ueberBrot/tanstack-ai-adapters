import { afterAll, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { createCoverageTracker, createTrace } from "vitest-spock";
import { runSpockTrace } from "vitest-spock/node";

import { isLinux } from "../../platform.test-utils.ts";
import { runtimes } from "../../runtimes.test-utils.ts";
import { ready, runTest, watchTellingEntry } from "./watcher.test-utils.ts";

const repository = new URL("../../../../..", import.meta.url).pathname;

const actions = [
  "change_mode",
  "make_file",
  "make_folder",
  "move_away",
  "move_back",
  "remove",
  "replace",
  "write",
] as const;

type Action = (typeof actions)[number];

type Entry =
  | "Missing"
  | { readonly File: number }
  | { readonly Folder: number };

interface World {
  aside: "None" | { readonly Some: number };
  changes: number;
  entry: Entry;
  modes: number;
  written: number;
}

interface Read {
  readonly read_entry: Entry;
  readonly read_written?: number;
}

type Step = Action | "pause" | "settle" | "told";

const names = [
  { bunModel: "run_on_bun", folder: "root", name: "x", named: "x" },
  {
    bunModel: "root_name_run_on_bun",
    folder: "root",
    name: "root",
    named: "its root folder",
  },
  {
    bunModel: "below_name_run_on_bun",
    folder: "root/x",
    name: "x/x",
    named: "its folder below the root",
  },
];

const againstReportsSpec = Effect.fnUntraced(function* replay(
  command: string,
  { folder: parent, name }: (typeof names)[number],
  steps: readonly Step[]
) {
  const fs = yield* FileSystem.FileSystem;
  const base = yield* fs.makeTempDirectoryScoped();
  const folder = `${base}/${parent}`;
  const path = `${base}/root/${name}`;
  const aside = `${base}/staged`;
  const moved = `${base}/moved`;

  yield* fs.makeDirectory(folder, { recursive: true });

  const watching = yield* watchTellingEntry(command, `${base}/root`, path);

  yield* watching.until(ready);

  const now: World = {
    aside: "None",
    changes: 0,
    entry: "Missing",
    modes: 0,
    written: 0,
  };

  const place = Effect.fnUntraced(function* moveFileToEntry() {
    yield* fs.writeFileString(aside, `file ${now.changes}`);

    yield* fs.rename(aside, path);
  });

  const append = (file: string) => fs.writeFileString(file, "+", { flag: "a" });

  const perform = {
    change_mode: Effect.suspend(() =>
      fs.chmod(folder, now.modes % 2 === 0 ? 0o755 : 0o750)
    ),
    make_file: Effect.suspend(place),
    make_folder: fs.makeDirectory(path),
    move_away: fs.rename(path, moved),
    move_back: Effect.andThen(append(moved), fs.rename(moved, path)),
    remove: fs.remove(path, { recursive: true }),
    replace: Effect.suspend(place),
    write: append(path),
  };

  const isFile = new Set<Action>(["make_file", "move_back", "replace"]);
  let file = 0;

  const rename = (action: Action) => {
    now.changes += 1;

    if (action === "make_file" || action === "replace") {
      file = now.changes;
    }

    if (isFile.has(action)) {
      now.entry = { File: file };
    } else {
      now.entry =
        action === "make_folder" ? { Folder: now.changes } : "Missing";
    }

    if (action === "move_away") {
      now.aside = { Some: file };
    } else if (action === "move_back") {
      now.aside = "None";
    }
  };

  const apply = (action: Action) => {
    if (action === "change_mode") {
      now.modes += 1;
    } else if (action !== "write") {
      rename(action);
    }

    if (action === "write" || action === "move_back") {
      now.written += 1;
    }
  };

  const read = new Map<string, Read>([["", { read_entry: "Missing" }]]);

  const remember = Effect.fnUntraced(function* readEntry(action: Action) {
    const seen = { read_entry: now.entry, read_written: now.written };

    if (action === "make_folder") {
      read.set("folder", seen);
    } else if (action === "write" || isFile.has(action)) {
      read.set(yield* fs.readFileString(path), seen);
    }
  });

  const reports = () => {
    const about = watching.events.flatMap((event, at) =>
      event.endsWith(` ${name}`) ? [{ at, event }] : []
    );

    const seen = read.get(watching.entries[about.at(-1)?.at ?? -1] ?? "");

    if (!seen) {
      throw new Error("a report shows an entry that no step made");
    }

    return {
      ...seen,
      said: about.filter(({ event }) => event.startsWith("rename ")).length,
    };
  };

  const trace = createTrace({
    ...now,
    read_entry: now.entry,
    read_written: 0,
    said: 0,
  });

  let syncs = 0;

  const sync = Effect.fnUntraced(function* waitForReport() {
    syncs += 1;

    yield* Effect.sleep("30 millis");

    yield* fs.writeFileString(`${base}/root/sync-${syncs}`, "");

    yield* watching.until(`sync-${syncs}`);
  });

  const settle = Effect.fnUntraced(function* waitForAllReports() {
    yield* sync();

    yield* sync();

    trace.saw({ ...reports(), kernel: [], look: "None", pending: [] });
  });

  const act = Effect.fnUntraced(function* changeEntry(action: Action) {
    apply(action);

    yield* perform[action];

    yield* remember(action);

    trace.step(action, [], { ...now });
  });

  for (const step of steps) {
    if (step === "settle") {
      yield* settle();
    } else if (step === "told") {
      yield* watching.until(name);

      trace.saw(reports());
    } else if (step === "pause") {
      yield* Effect.sleep("5 millis");
    } else {
      yield* act(step);
    }
  }

  yield* settle();

  return trace;
});

const runs: readonly {
  readonly steps: readonly Step[];
  readonly what: string;
}[] = [
  {
    steps: ["make_file", "told", "remove"],
    what: "a file removed right after its report",
  },
  {
    steps: ["make_file", "told", "replace", "told", "remove"],
    what: "a file replaced and removed right after each report",
  },
  {
    steps: ["make_file", "told", "write", "told", "write"],
    what: "a second write right after the report of the first",
  },
  {
    steps: ["make_folder", "pause", "remove", "pause", "make_file"],
    what: "changes about as long apart as the second look",
  },
  {
    steps: ["change_mode", "make_folder", "told", "remove"],
    what: "a folder made right after its folder got another mode",
  },
  {
    steps: ["make_file", "settle", "change_mode", "remove", "make_folder"],
    what: "a file swapped for a folder at once",
  },
  {
    steps: ["make_file", "told", "move_away", "move_back"],
    what: "a file moved away, written and moved back right after its report",
  },
];

const programs = runtimes.flatMap(({ command, name: runtime }) =>
  names.map((named) => ({
    command,
    runtime,
    entry: named,
    model: runtime === "Bun" ? named.bunModel : "reports_on_node",
    named: named.named,
  }))
);

const models = new Set(programs.map(({ model }) => model));
const coverage = createCoverageTracker();
const matched = new Set<string>();

const checkAgainstReportsSpec = Effect.fnUntraced(function* checkTrace(
  model: string,
  trace: Effect.Success<ReturnType<typeof againstReportsSpec>>
) {
  const { outcome, ...report } = yield* Effect.promise(
    async () =>
      await runSpockTrace(
        {
          model,
          ndjson: trace.toNdjson(),
          spec: "spec/sandbox_native/reports.spock",
        },
        { rootDir: repository }
      )
  );

  coverage.record({ ...report, outcome }, trace.lines());

  if (outcome.kind === "matches") {
    matched.add(model);
  }

  return outcome;
});

describe.skipIf(!isLinux)(
  "the watcher program against spec/sandbox_native/reports.spock",
  () => {
    afterAll(() => {
      coverage.assertCoverage({ requireActions: [...actions] });

      for (const model of models) {
        if (!matched.has(model)) {
          throw new Error(`no run of the watcher matched ${model}`);
        }
      }
    });

    describe.each(programs)(
      "run by $runtime reports an entry named like $named",
      ({ command, entry, model }) => {
        it.live.each(runs)(
          "after $what",
          Effect.fnUntraced(function* test({ steps }) {
            const trace = yield* runTest(
              againstReportsSpec(command, entry, steps).pipe(
                Effect.timeout("2 seconds")
              )
            );

            const outcome = yield* checkAgainstReportsSpec(model, trace);

            expect(outcome).toStrictEqual({ kind: "matches" });
          })
        );
      }
    );
  }
);
