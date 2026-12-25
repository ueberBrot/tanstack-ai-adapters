import { afterAll, describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { createCoverageTracker, createTrace } from "vitest-spock";
import { runSpockTrace } from "vitest-spock/node";

import { hold } from "../../../src/bubblewrap/placeholders.ts";
import type { Placeholder } from "../../../src/bubblewrap/placeholders.ts";
import { placeholdersOf, placesOf } from "../../../src/bubblewrap/plan/plan.ts";
import { isLinux } from "../../platform.test-utils.ts";
import { fileOf, hostWithCommands } from "../../sandbox.test-utils.ts";

const repository = fileOf(new URL("../../../../..", import.meta.url));

const coverage = createCoverageTracker();

const commands = ["c1", "c2", "c3"] as const;

type Command = (typeof commands)[number];

const Step = Schema.Tuple([
  Schema.Literals(commands),
  Schema.Literals(["next", "next", "next", "next", "next", "crash", "user"]),
]);

const Run = Schema.Struct({
  owned: Schema.Boolean,
  steps: Schema.Array(Step).check(
    Schema.isMinLength(8),
    Schema.isMaxLength(24)
  ),
});

const denied = ".envrc";

const planOf = (root: string, pattern: string) =>
  placesOf({
    allowWrite: [],
    everything: false,
    hostPath: "",
    waypoints: [],
    otherSandboxes: [],
    readable: [],
    sockets: [],
    unreadable: [],
    writable: [root],
    writeDenied: { except: [], paths: [], patterns: [pattern], roots: [root] },
  });

const createProject = Effect.fnUntraced(function* project(owned: boolean) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());

  if (owned) {
    yield* fs.makeDirectory(`${root}/${denied}`);
  }

  return root;
});

const againstSpec = Effect.fnUntraced(function* runSteps({
  owned,
  steps,
}: typeof Run.Type) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* createProject(owned);
  const at = `${root}/${denied}`;
  const holders = new Map<string, Command>();

  let isOwned = owned;

  const folder = Effect.gen(function* lookAtFolder() {
    if (!(yield* fs.exists(at))) {
      return "Missing";
    }

    const { mode } = yield* fs.lstat(at);
    const names = yield* fs.readDirectory(at);

    return {
      Stands: {
        holds: names.map((name) => [
          holders.get(name),
          name.startsWith("tanstack-sandbox-keep-"),
        ]),
        marked: mode % 0o2000 === 0o1700,
      },
    };
  });

  const phases = new Map(commands.map((command) => [command, "Idle"]));

  const trace = createTrace({
    folder: yield* folder,
    phase: [...phases],
    owned,
  });

  const log = Effect.fnUntraced(function* logStep(
    action: string,
    command: Command,
    phase: string,
    seen: string | Readonly<Record<string, boolean>> = phase
  ) {
    phases.set(command, phase);

    trace.step(action, [command], {
      folder: yield* folder,
      [`phase[${command}]`]: seen,
    });
  });

  const holdUntil = Effect.fnUntraced(function* holdAndPause(
    held: readonly Placeholder[],
    letting: Deferred.Deferred<boolean>,
    goOn: Deferred.Deferred<boolean>
  ) {
    const pause = Deferred.succeed(letting, true).pipe(
      Effect.andThen(Deferred.await(goOn))
    );

    const pausing = {
      ...fs,
      lstat: (path) =>
        (path === at ? pause : Effect.void).pipe(
          Effect.andThen(fs.lstat(path))
        ),
    } satisfies FileSystem.FileSystem;

    yield* Effect.forEach(held, hold, { discard: true }).pipe(
      Effect.provideService(FileSystem.FileSystem, pausing)
    );
  });

  const userStep = Effect.gen(function* makeOrRemove() {
    const isThere = yield* fs.exists(at);

    if (!isThere) {
      yield* fs.makeDirectory(at);
    } else if (isOwned && (yield* fs.readDirectory(at)).length === 0) {
      yield* fs.remove(`${at}/`);
    } else {
      return;
    }

    isOwned = !isThere;

    trace.step(isThere ? "user_removes" : "user_makes", [], {
      folder: yield* folder,
      owned: isOwned,
    });
  });

  const deniedOf = (command: Command) =>
    command === "c2" && !isOwned ? `${denied}/below` : denied;

  const lifeOf = function* lifeOf(command: Command) {
    for (;;) {
      const scope = Scope.makeUnsafe();
      const letting = Deferred.makeUnsafe<boolean>();
      const goOn = Deferred.makeUnsafe<boolean>();
      const ending = Deferred.makeUnsafe<boolean>();
      const planned: Placeholder[] = [];

      let isKept = false;

      yield Effect.gen(function* look() {
        planned.push(...placeholdersOf(yield* planOf(root, deniedOf(command))));

        isKept = planned.some(({ keep }) => keep);

        yield* log("look", command, "Looked", { Looked: isKept });
      });

      yield Effect.gen(function* makeHold() {
        yield* holdUntil(planned, letting, goOn).pipe(Scope.provide(scope));

        for (const name of yield* fs.readDirectory(at)) {
          holders.set(name, holders.get(name) ?? command);
        }

        yield* log("hold", command, "Running", { Running: isKept });
      });

      yield Effect.gen(function* removeHold() {
        yield* Scope.close(scope, Exit.void).pipe(
          Effect.andThen(Deferred.succeed(ending, true)),
          Effect.forkDetach
        );

        yield* Deferred.await(letting);

        yield* log("let_go", command, "LetGo", { LetGo: isKept });
      });

      yield Effect.gen(function* removeFolder() {
        yield* Deferred.succeed(goOn, true);

        yield* Deferred.await(ending);

        yield* log("release", command, "Idle");
      });
    }
  };

  const lives = {
    c1: lifeOf("c1"),
    c2: lifeOf("c2"),
    c3: lifeOf("c3"),
  };

  const isBusy = (command: Command) =>
    !["Crashed", "Idle"].includes(phases.get(command) ?? "Idle");

  for (const [command, how] of steps) {
    if (how === "user") {
      yield* userStep;
    } else if (how === "crash" && isBusy(command)) {
      yield* log("crash", command, "Crashed");
    } else if (phases.get(command) !== "Crashed") {
      yield* lives[command].next().value;
    }
  }

  for (const command of commands) {
    while (isBusy(command)) {
      yield* lives[command].next().value;
    }
  }

  const rootDir = yield* repository;

  const report = yield* Effect.promise(
    async () =>
      await runSpockTrace(
        {
          model: "stand_ins",
          ndjson: trace.toNdjson(),
          spec: "spec/sandbox_native/stand_ins.spock",
        },
        { rootDir }
      )
  );

  if (report.outcome.kind === "matches") {
    coverage.record(report, trace.lines());
  }

  return {
    nothingCrashed: [...phases.values()].every((phase) => phase === "Idle"),
    outcome: report.outcome,
    owned: isOwned,
    stands: yield* fs.exists(at),
  };
}, Effect.scoped);

const take = (...taken: readonly Command[]) =>
  taken.map((command) => [command, "next"] as const);

const crash = (command: Command) => [command, "crash"] as const;

const user = ["c1", "user"] as const;

describe.skipIf(!isLinux)(
  "the stand-in folders of commands against spec/sandbox_native/stand_ins.spock",
  () => {
    afterAll(() => {
      const { leafActions } = coverage.snapshot();

      coverage.assertCoverage({
        requireActions: leafActions.filter((name) => name !== "Project::make"),
      });
    });

    it.live.each<{
      readonly name: string;
      readonly run: typeof Run.Type;
      readonly stands: boolean;
    }>([
      {
        name: "removes the folder when a command looks between the two removals of another one",
        run: {
          owned: false,
          steps: take("c1", "c1", "c1", "c2", "c2", "c1", "c2", "c2"),
        },
        stands: false,
      },
      {
        name: "keeps the folder for a command that still runs when others end",
        run: {
          owned: false,
          steps: take("c1", "c2", "c1", "c2", "c3", "c3", "c1", "c2", "c2"),
        },
        stands: false,
      },
      {
        name: "keeps the user's empty folder when commands end at the same time",
        run: {
          owned: true,
          steps: take("c1", "c1", "c2", "c1", "c3", "c2", "c3", "c2"),
        },
        stands: true,
      },
      {
        name: "keeps the folder that the user makes after a command looked and before it has its hold",
        run: {
          owned: false,
          steps: [...take("c1"), user, ...take("c1", "c1", "c1")],
        },
        stands: true,
      },
      {
        name: "leaves no folder when the user removes the empty folder after a command looked and before it has its hold",
        run: {
          owned: true,
          steps: [...take("c1"), user, ...take("c1", "c1", "c1")],
        },
        stands: false,
      },
      {
        name: "keeps the folder that the user makes when another command removed the stand-in, and before this one does",
        run: {
          owned: false,
          steps: [
            ...take("c1", "c1", "c1", "c3", "c3", "c3", "c1"),
            user,
            ...take("c3"),
          ],
        },
        stands: true,
      },
      {
        name: "removes the folder that a crash left without a hold",
        run: {
          owned: false,
          steps: [...take("c1", "c1", "c1"), crash("c1"), ...take("c2")],
        },
        stands: false,
      },
      {
        name: "leaves the folder to the user when a command crashed with its hold in it",
        run: {
          owned: false,
          steps: [...take("c1", "c1"), crash("c1"), ...take("c2", "c2")],
        },
        stands: true,
      },
    ])(
      "$name",
      Effect.fnUntraced(function* test({ run, stands }) {
        const seen = yield* againstSpec(run).pipe(
          Effect.provide(hostWithCommands)
        );

        expect(seen).toMatchObject({ outcome: { kind: "matches" }, stands });
      })
    );

    it.live.prop(
      "leaves the folders as they were in every order of the steps of three commands",
      [Run],
      ([run]) =>
        againstSpec(run).pipe(
          Effect.map(
            ({ nothingCrashed, outcome, owned, stands }) =>
              outcome.kind === "matches" &&
              (!nothingCrashed || stands === owned)
          ),
          Effect.provide(hostWithCommands)
        ),
      { arbitrary: { runs: 25 } }
    );

    const holdWithoutLook = Effect.gen(function* holdWithoutLook() {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* createProject(false);
      const scope = yield* Scope.make();

      let isLocked = true;

      yield* Effect.ignore(
        hold({ at: `${root}/${denied}`, keep: false }).pipe(
          Scope.provide(scope),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            lstat: (path) => fs.lstat(isLocked ? `${root}/missing` : path),
          })
        )
      );

      isLocked = false;

      const held = yield* fs.readDirectory(root);

      yield* Scope.close(scope, Exit.void);

      return { held, left: yield* fs.readDirectory(root) };
    }).pipe(Effect.scoped, Effect.provide(hostWithCommands));

    it.live(
      "leaves nothing when the folder cannot be looked at after the hold was made",
      Effect.fnUntraced(function* leavesNothingWhenThe() {
        const left = yield* holdWithoutLook;

        expect(left).toStrictEqual({ held: [denied], left: [] });
      })
    );

    const runFreely = Effect.gen(function* runFreely() {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* createProject(false);

      yield* fs.makeDirectory(`${root}/empty`);

      const once = (pattern: string) =>
        planOf(root, pattern).pipe(
          Effect.flatMap((places) =>
            Effect.forEach(placeholdersOf(places), hold, { discard: true })
          ),
          Effect.andThen(Effect.yieldNow),
          Effect.scoped,
          Effect.retry({ times: 10 })
        );

      yield* Effect.all(
        [".vscode", ".vscode/settings.json", "empty", "empty/below"].flatMap(
          (pattern) =>
            Array.from({ length: 3 }, () =>
              Effect.repeat(once(pattern), { times: 40 })
            )
        ),
        { concurrency: "unbounded" }
      );

      return yield* fs.readDirectory(root, { recursive: true });
    }).pipe(Effect.scoped, Effect.provide(hostWithCommands));

    it.live(
      "leaves no folder of commands that run freely at the same time, and the user's empty folder",
      Effect.fnUntraced(function* leavesNoFolderOf() {
        const left = yield* runFreely;

        expect(left).toStrictEqual(["empty"]);
      })
    );
  }
);
