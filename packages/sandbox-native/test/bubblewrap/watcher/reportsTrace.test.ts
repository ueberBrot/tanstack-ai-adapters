import { afterAll, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { createCoverageTracker, createTrace } from "vitest-spock";
import { runSpockTrace } from "vitest-spock/node";

import { isLinux } from "../../platform.test-utils.ts";
import { runtimes } from "../../runtimes.test-utils.ts";
import { ready, runTest, watchWith } from "./watcher.test-utils.ts";

const repository = new URL("../../../../..", import.meta.url).pathname;

const actions = [
  "change_mode",
  "make_file",
  "make_folder",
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
  changes: number;
  entry: Entry;
  modes: number;
  written: number;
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
  const staged = `${base}/staged`;

  yield* fs.makeDirectory(folder, { recursive: true });

  const watching = yield* watchWith([command], `${base}/root`);

  yield* watching.until(ready);

  const now: World = { changes: 0, entry: "Missing", modes: 0, written: 0 };

  const place = Effect.fnUntraced(function* moveFileToEntry() {
    yield* fs.writeFileString(staged, "");

    yield* fs.rename(staged, path);
  });

  const perform = {
    change_mode: Effect.suspend(() =>
      fs.chmod(folder, now.modes % 2 === 0 ? 0o755 : 0o750)
    ),
    make_file: place(),
    make_folder: fs.makeDirectory(path),
    remove: fs.remove(path, { recursive: true }),
    replace: place(),
    write: fs.writeFileString(path, "more", { flag: "a" }),
  };

  const read = { read_entry: now.entry, read_written: 0 };
  let handled = 0;

  const reports = () => {
    const about = watching.events.filter((event) => event.endsWith(` ${name}`));

    if (about.length > handled) {
      handled = about.length;

      read.read_entry = now.entry;

      read.read_written = now.written;
    }

    return {
      ...read,
      said: about.filter((event) => event.startsWith("rename ")).length,
    };
  };

  const trace = createTrace({ ...now, ...reports() });

  let syncs = 0;

  const settle = Effect.fnUntraced(function* waitForAllReports() {
    syncs += 1;

    yield* Effect.sleep("30 millis");

    yield* fs.writeFileString(`${base}/root/sync-${syncs}`, "");

    yield* watching.until(`sync-${syncs}`);

    trace.saw({ ...reports(), kernel: [], look: "None", pending: [] });
  });

  const act = Effect.fnUntraced(function* changeEntry(action: Action) {
    if (action === "change_mode") {
      now.modes += 1;
    } else if (action === "write") {
      now.written += 1;
    } else {
      now.changes += 1;

      now.entry = {
        make_file: { File: now.changes },
        make_folder: { Folder: now.changes },
        remove: "Missing" as const,
        replace: { File: now.changes },
      }[action];
    }

    yield* perform[action];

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
