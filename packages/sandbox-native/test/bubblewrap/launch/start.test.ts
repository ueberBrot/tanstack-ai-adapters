import { describe, expect, it } from "@effect/vitest";
import type { SandboxHandle } from "@tanstack/ai-sandbox";
import * as Arr from "effect/Array";
import { uuidV4Unsafe } from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import { bubblewrapSandbox } from "../../../src/Bubblewrap.ts";
import { launch } from "../../../src/bubblewrap/launch.ts";
import type { PlanInput } from "../../../src/bubblewrap/plan/input.ts";
import { watchFolder } from "../../../src/bubblewrap/watch.ts";
import { fileCommandRunner, shell } from "../../../src/platform/fileCommand.ts";
import { Platform } from "../../../src/platform/platform.ts";
import { isLinux } from "../../platform.test-utils.ts";
import {
  eventually,
  hostWithCommands,
  hostWithPlatform,
  inSequence,
  startUpstream,
} from "../../sandbox.test-utils.ts";
import {
  createVisibleFolder,
  sandboxOf,
  sh,
  visibleFolder,
} from "../linux.test-utils.ts";

interface World {
  readonly folder: string;
  readonly outside: string;
}

interface ChangedStart {
  readonly change: string;
  readonly beforeLstatOfFolder?: number;
  readonly rules?: (world: World) => Partial<PlanInput>;
}

const startsOnce = Layer.effect(
  Platform,
  Platform.pipe(
    Effect.map((platform) => ({ ...platform, canStartAgain: () => false }))
  )
).pipe(Layer.provideMerge(hostWithPlatform));

const startAfter = Effect.fnUntraced(function* startAfter({
  change,
  beforeLstatOfFolder,
  rules = () => ({}),
}: ChangedStart) {
  return yield* Effect.gen(function* changeBeforeStart() {
    const fs = yield* FileSystem.FileSystem;
    const temp = yield* createVisibleFolder;
    const world = { folder: `${temp}/folder`, outside: `${temp}/outside` };

    const onHost = (script: string) =>
      sh(script, [world.folder, world.outside]);

    yield* onHost(
      'mkdir "$1" "$2" "$1/below"; echo before | tee "$2/file" > "$1/file"'
    );

    const changeOnce = yield* Effect.cached(onHost(change));
    const lstatsOfFolder = yield* Ref.make(0);

    const host = {
      ...fs,
      lstat: (path) =>
        Ref.updateAndGet(lstatsOfFolder, (count) =>
          path === world.folder ? count + 1 : count
        ).pipe(
          Effect.flatMap((count) =>
            Effect.when(
              changeOnce,
              Effect.succeed(
                path === world.folder && count === beforeLstatOfFolder
              )
            )
          ),
          Effect.andThen(fs.lstat(path))
        ),
    } satisfies FileSystem.FileSystem;

    const refused = yield* fileCommandRunner(
      (command, surroundings) =>
        launch({
          plan: {
            allowWrite: [world.folder],
            everything: false,
            hostPath: "",
            waypoints: [],
            otherSandboxes: [],
            readable: [],
            sockets: [],
            unreadable: [],
            writable: [],
            writeDenied: {
              except: [],
              paths: [],
              patterns: [],
              roots: [world.folder],
            },
            ...rules(world),
          },
          script: (guard, started) => [
            `${guard}\n${started}\nexec "$@"`,
            "sh",
            ...command,
          ],
          surroundings,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, host),
          Effect.tap(() => changeOnce),
          Effect.provide(hostWithCommands)
        ),
      "/"
    )(
      shell('echo evil > "$1/file"; echo evil > "$1/ran"', [world.folder])
    ).pipe(Effect.flip);

    return {
      refused: refused.message,
      files: yield* onHost(
        'cd "$1/.." && find . -mindepth 2 | sort; cat outside/file'
      ),
    };
  }).pipe(Effect.scoped, Effect.provide(startsOnce));
});

describe.skipIf(!isLinux)("the start of a command in bubblewrap", () => {
  it.live(
    "names a first process that ended as gone when nobody collects it, as in a container without an init",
    Effect.fnUntraced(
      function* namesZombieAsGone() {
        const { groupOf } = yield* Platform;

        const parent = yield* ChildProcess.make(
          "/bin/sh",
          [
            "-c",
            '(until grep -q sleep "/proc/$$/comm"; do :; done) & echo "{\\"child-pid\\": $!}" >&3; echo ok >&5; exec 3>&- 5>&-; exec sleep 60',
          ],
          {
            additionalFds: {
              fd3: { type: "output" },
              fd5: { type: "output" },
              fd6: { type: "input" },
            },
          }
        );

        const { ended, id } = yield* Effect.flatMap(
          groupOf(parent),
          Effect.fromOption
        );

        const waited = yield* Effect.timeoutOption(ended, "2 seconds");
        const fs = yield* FileSystem.FileSystem;

        expect(yield* fs.readFileString(`/proc/${id}/stat`)).toContain(") Z ");

        expect(Option.isSome(waited)).toBeTruthy();
      },
      Effect.scoped,
      Effect.provide(hostWithPlatform)
    )
  );

  it.live(
    "gives a command its variables also when they are named like those of the script that starts it",
    Effect.fnUntraced(function* givesACommandIts() {
      const names = ["command", "ready", "relay", "runtime", "state"];

      const box = yield* sandboxOf();

      const { stdout } = yield* Effect.promise(
        async () =>
          await box.process.exec(
            names.map((name) => `echo "$${name}"`).join("; "),
            {
              env: Object.fromEntries(
                names.map((name) => [name, `my ${name}`])
              ),
            }
          )
      );

      expect(stdout).toBe(names.map((name) => `my ${name}\n`).join(""));
    })
  );

  it.live.each<{
    readonly end: (
      box: SandboxHandle,
      controller: AbortController
    ) => Promise<void>;
    readonly name: string;
  }>([
    {
      end: async (_box, controller) => {
        controller.abort();

        await Promise.resolve();
      },
      name: "an abort",
    },
    {
      end: async (box) => {
        await box.destroy();
      },
      name: "destroy()",
    },
  ])(
    "leaves no process of a command that $name stops at any moment of its start, and never runs the command after that",
    Effect.fnUntraced(function* leavesNoProcessOf({ end }) {
      const marker = `late-${uuidV4Unsafe()}`;

      const dir = yield* visibleFolder;

      yield* sh(
        'mkdir "$1/data"; for n in $(seq 60); do echo > "$1/data/$n.json"; done',
        [dir]
      );

      const delays = Arr.makeBy(10, (at) => at * 12);

      const endAt = Effect.fnUntraced(function* endAt(delay: number) {
        const box = yield* sandboxOf({
          dir,
          filesystem: { denyWrite: ["data/*.json"] },
        });

        const controller = new AbortController();

        const settled = Promise.allSettled([
          box.process.exec(`sleep 0.5; echo ran > ${marker}`, {
            signal: controller.signal,
          }),
        ]);

        yield* Effect.sleep(delay);

        yield* Effect.promise(async () => {
          await end(box, controller);
        });

        return yield* Effect.promise(async () => await settled);
      });

      const late = yield* Effect.forEach(delays, endAt, {
        concurrency: "unbounded",
      });

      expect(late).toHaveLength(delays.length);

      expect(
        yield* eventually(
          sh(`pgrep -fc "[l]${marker.slice(1)}"`),
          (count) => count === "0\n",
          "2 seconds"
        )
      ).toBe("0\n");

      expect(yield* sh('[ -e "$1" ] && echo ran', [`${dir}/${marker}`])).toBe(
        ""
      );
    })
  );

  it.live(
    "runs nothing when a writable folder became a link after the rules were read",
    Effect.fnUntraced(function* runsNothingWhenA() {
      const { files, refused } = yield* startAfter({
        change: 'rm -r "$1" && ln -s "$2" "$1"',
      });

      expect(refused).toContain("was replaced while the command started");
      expect(files).toBe("./outside/file\nbefore\n");
    })
  );

  it.live(
    "runs nothing when a writable folder became a link while the rules were read",
    Effect.fnUntraced(function* runsNothingWhenA() {
      const { files, refused } = yield* startAfter({
        beforeLstatOfFolder: 2,
        change: 'rm -r "$1" && ln -s "$2" "$1"',
        rules: () => ({ everything: true }),
      });

      expect(refused).toContain("was replaced with a link");
      expect(files).toBe("./outside/file\nbefore\n");
    })
  );

  it.live.each<ChangedStart & { readonly left: string; readonly name: string }>(
    [
      {
        change: 'rm -r "$1/below"',
        left: "./folder/file\n./outside/file\nbefore\n",
        name: "the folder of another sandbox",
        rules: ({ folder }) => ({
          otherSandboxes: [{ record: "", root: `${folder}/below` }],
        }),
      },
      {
        change: 'rm -r "$1/below"',
        left: "./folder/file\n./outside/file\nbefore\n",
        name: "a denied folder",
        rules: ({ folder }) => ({ unreadable: [`${folder}/below`] }),
      },
      {
        change: 'mv "$1/file" "$1/moved"',
        left: "./folder/below\n./folder/moved\n./outside/file\nbefore\n",
        name: "a denied file",
        rules: ({ folder }) => ({ unreadable: [`${folder}/file`] }),
      },
    ]
  )(
    "runs nothing and makes nothing on the host when $name vanished after the rules were read",
    Effect.fnUntraced(function* runsNothingAndMakes({
      change,
      left,
      rules = () => ({}),
    }) {
      const { files, refused } = yield* startAfter({ change, rules });

      expect(refused).toContain("Can't find source path");

      expect(files).toBe(left);
    })
  );

  it.live(
    "starts a watcher again when the socket of a host program vanished after the rules were read",
    Effect.fnUntraced(function* startsAWatcherAgain() {
      const folder = yield* visibleFolder;

      const socket = `${folder}/socket`;

      const program = yield* startUpstream(socket, "daemon");

      let starts = 0;

      yield* Effect.gen(function* watchOnceReady() {
        const fs = yield* FileSystem.FileSystem;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const ready = yield* Deferred.make<boolean>();

        const watching = watchFolder(folder, "", [], {
          onEnd: Effect.void,
          onReady: () => {
            Deferred.doneUnsafe(ready, Effect.succeed(true));
          },
        }).pipe(
          Stream.unwrap,
          Stream.runDrain,
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, {
            ...spawner,
            spawn: (command) => {
              starts += 1;

              return fs
                .remove(socket, { force: true })
                .pipe(Effect.andThen(spawner.spawn(command)));
            },
          })
        );

        yield* Effect.raceFirst(Deferred.await(ready), watching);
      }).pipe(Effect.scoped, Effect.provide(hostWithCommands));

      yield* program.close;

      expect(starts).toBeGreaterThan(1);
    })
  );

  it.live(
    "succeeds while other sandboxes in a writable folder come and go",
    Effect.fnUntraced(function* succeedsWhileOtherSandboxes() {
      const baseDir = yield* visibleFolder;

      const box = yield* sandboxOf({ filesystem: { allowWrite: [baseDir] } });

      const others = bubblewrapSandbox({ baseDir });

      const comeAndGo = inSequence(6, async () => {
        const other = await others.create({});

        await other.destroy();
      });

      const results = yield* Effect.promise(
        async () =>
          await inSequence(
            12,
            async (run) => await box.process.exec(`echo ${run}`)
          )
      );

      yield* Effect.promise(async () => {
        await comeAndGo;
      });

      expect(yield* sh('ls "$1"', [baseDir])).toBe("");

      expect(results.map(({ stdout }) => stdout)).toStrictEqual(
        results.map((_result, run) => `${run}\n`)
      );
    })
  );
});
