import { afterAll, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import type * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { createCoverageTracker, createTrace } from "vitest-spock";
import { runSpockTrace } from "vitest-spock/node";

import { launch } from "../../../src/bubblewrap/launch.ts";
import { hostWithCommands } from "../../sandbox.test-utils.ts";
import { withEmptyTables } from "./sockets.test-utils.ts";

const repository = new URL("../../../../..", import.meta.url).pathname;

const coverage = createCoverageTracker();

type Step =
  | "bind"
  | "cover"
  | "end"
  | "fail"
  | "lead"
  | "look"
  | "make"
  | "remove";

interface Kind {
  readonly at: string;
  readonly make: "file" | "folder";
  readonly mode: number;
}

const kinds = {
  file: { at: "key", make: "file", mode: 0o600 },
  lookalike: { at: "key", make: "file", mode: 0o444 },
  sandbox: { at: "other", make: "folder", mode: 0o700 },
} satisfies Record<string, Kind>;

const madeByBwrap = { file: 0o444, folder: 0o755 };

const againstSpec = Effect.fnUntraced(function* runSteps(
  { at: name, make, mode }: Kind,
  steps: readonly Step[]
) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const scope = yield* Scope.make();
  const writable = `${root}/writable`;
  const folder = `${writable}/folder`;
  const outside = `${root}/outside`;
  const at = `${folder}/${name}`;
  const alike = mode === madeByBwrap[make];

  const create = (as: number, path = at) =>
    (make === "file"
      ? fs.writeFileString(path, "")
      : fs.makeDirectory(path)
    ).pipe(Effect.andThen(fs.chmod(path, as)));

  yield* fs.makeDirectory(folder, { recursive: true });

  yield* fs.makeDirectory(outside);

  yield* create(madeByBwrap[make], `${outside}/${name}`);

  yield* create(mode);

  let isOwned = true;
  let isLedOut = false;

  const file = Effect.gen(function* lookAtFile() {
    if (isLedOut || !(yield* fs.exists(at))) {
      return "Missing";
    }

    const info = yield* fs.lstat(at);

    return isOwned
      ? { Owned: info.mode % 0o1000 === madeByBwrap[make] }
      : "Remade";
  });

  const trace = createTrace({
    file: yield* file,
    led_out: false,
    outside: true,
    owned: true,
    phase: "Idle",
  });

  const actions: Record<
    Step,
    () => Effect.Effect<void, unknown, Layer.Success<typeof hostWithCommands>>
  > = {
    bind: () =>
      Effect.sync(() => trace.step("bind", [], { phase: { Bound: alike } })),
    cover: () =>
      Effect.gen(function* remakeMissing() {
        if (!(yield* fs.exists(at))) {
          yield* create(madeByBwrap[make]);
        }

        trace.step("cover", [], {
          file: yield* file,
          phase: { Covered: alike },
        });
      }),
    end: () =>
      Effect.gen(function* endCommand() {
        yield* Scope.close(scope, Exit.void);

        trace.step("end", [], {
          file: yield* file,
          outside: yield* fs.exists(`${outside}/${name}`),
          phase: { Ended: alike },
        });
      }),
    fail: () =>
      Effect.gen(function* endStart() {
        yield* Scope.close(scope, Exit.void);

        trace.step("fail", [], { file: yield* file, phase: { Ended: alike } });
      }),
    lead: () =>
      Effect.gen(function* leadOut() {
        yield* fs.rename(folder, `${folder}-moved`);

        yield* fs.symlink(outside, folder);

        isLedOut = true;

        trace.step("lead_out", [], {
          file: yield* file,
          led_out: true,
          owned: false,
        });
      }),
    look: () =>
      Effect.gen(function* planCommand() {
        yield* launch({
          plan: {
            allowWrite: [writable],
            everything: true,
            hostPath: "",
            waypoints: [],
            otherSandboxes: make === "folder" ? [{ record: "", root: at }] : [],
            readable: [],
            sockets: ["/"],
            unreadable: make === "file" ? [at] : [],
            writable: [],
            writeDenied: {
              except: [],
              paths: [],
              patterns: [],
              roots: [writable],
            },
          },
          script: () => [],
          surroundings: { cwd: "/", env: {} },
        }).pipe(withEmptyTables, Scope.provide(scope));

        trace.step("look", [], { phase: { Looked: alike } });
      }),
    make: () =>
      Effect.gen(function* makeAgain() {
        yield* create(kinds.file.mode);

        isOwned = true;

        trace.step("owner_makes", [], { file: yield* file, owned: true });
      }),
    remove: () =>
      Effect.gen(function* removeOwn() {
        yield* fs.remove(at, { recursive: true });

        isOwned = false;

        trace.step("owner_removes", [], { file: yield* file, owned: false });
      }),
  };

  for (const step of steps) {
    yield* actions[step]();
  }

  const { outcome, ...report } = yield* Effect.promise(
    async () =>
      await runSpockTrace(
        {
          model: "covers",
          ndjson: trace.toNdjson(),
          spec: "spec/sandbox_native/covers.spock",
        },
        { rootDir: repository }
      )
  );

  coverage.record({ ...report, outcome }, trace.lines());

  return { outcome, stands: yield* fs.exists(at) };
}, Effect.scoped);

describe("the cover over a file against spec/sandbox_native/covers.spock", () => {
  afterAll(() => {
    coverage.assertCoverage({
      requireActions: coverage.snapshot().leafActions,
    });
  });

  it.live.each<{
    readonly kind: keyof typeof kinds;
    readonly name: string;
    readonly stands: boolean;
    readonly steps: readonly Step[];
  }>([
    {
      kind: "file",
      name: "keeps the file that nobody removed",
      stands: true,
      steps: ["look", "bind", "cover", "end"],
    },
    {
      kind: "lookalike",
      name: "keeps an empty file that only its owner reads, and that nobody removed",
      stands: true,
      steps: ["look", "bind", "cover", "end"],
    },
    {
      kind: "file",
      name: "removes the file that bubblewrap made because its owner removed it between the two steps",
      stands: false,
      steps: ["look", "bind", "remove", "cover", "end"],
    },
    {
      kind: "sandbox",
      name: "removes the folder that bubblewrap made because another sandbox went between the two steps",
      stands: false,
      steps: ["look", "bind", "remove", "cover", "end"],
    },
    {
      kind: "file",
      name: "keeps the file that its owner made again while the command ran",
      stands: true,
      steps: ["look", "bind", "cover", "remove", "make", "end"],
    },
    {
      kind: "file",
      name: "keeps the file outside that an older command led the path to",
      stands: true,
      steps: ["look", "bind", "cover", "lead", "end"],
    },
    {
      kind: "sandbox",
      name: "makes nothing when the folder was gone before the first step",
      stands: false,
      steps: ["look", "remove", "fail"],
    },
  ])(
    "$name",
    Effect.fnUntraced(function* test({ kind, stands, steps }) {
      expect(
        yield* againstSpec(kinds[kind], steps).pipe(
          Effect.provide(hostWithCommands)
        )
      ).toStrictEqual({ outcome: { kind: "matches" }, stands });
    })
  );
});
