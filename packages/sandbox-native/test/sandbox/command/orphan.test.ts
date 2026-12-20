import { beforeAll, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  isLinux,
  isSupported,
  nativeSandbox,
} from "../../platform.test-utils.ts";
import {
  eventually,
  hostWithCommands,
  isRunning,
  leaveTheGroup,
  onHost,
  processId,
  startUpstream,
  stopWhenScopeCloses,
} from "../../sandbox.test-utils.ts";

const throughProxy = (host: string, port: string) =>
  `curl -s -o /dev/null -w '%{http_code}' --max-time 3 -x http://${host}:${port} http://example.invalid/`;

const readHostFile = Effect.fnUntraced(function* readHostFile(file: string) {
  return yield* onHost(
    Effect.gen(function* read() {
      const fs = yield* FileSystem.FileSystem;

      return (yield* fs.exists(file)) ? yield* fs.readFileString(file) : "";
    })
  );
});

const runTimedOutFixture = Effect.fnUntraced(function* runTimedOutFixture(
  pidFile: string
) {
  return yield* Effect.gen(function* runFixture() {
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const here = yield* path.fromFileUrl(new URL(".", import.meta.url));
    const repository = path.resolve(here, "../../../../..");

    return yield* spawner.string(
      ChildProcess.make(
        path.join(repository, "node_modules/.bin/vp"),
        [
          "test",
          "run",
          "--testTimeout",
          "100",
          path.join(here, "timedOut.test.ts"),
        ],
        {
          cwd: repository,
          env: { LEFT_GROUP_PID_FILE: pidFile },
          extendEnv: true,
        }
      ),
      { includeStderr: true }
    );
  }).pipe(Effect.provide(hostWithCommands));
});

describe.skipIf(!isSupported)("a process that leaves its group", () => {
  let kept = "";

  beforeAll(
    Effect.fnUntraced(function* setUp() {
      kept = yield* onHost(
        Effect.gen(function* createKept() {
          const fs = yield* FileSystem.FileSystem;

          return yield* fs.realPath(
            yield* fs.makeTempDirectory({ prefix: "seatbelt-orphan-" })
          );
        })
      );

      yield* Effect.addFinalizer(() =>
        onHost(
          Effect.gen(function* removeKept() {
            const fs = yield* FileSystem.FileSystem;

            yield* fs.remove(kept, { force: true, recursive: true });
          })
        ).pipe(Effect.orDie)
      );
    })
  );

  it.live(
    "leaves the port of its closed channel to no other listener, over IPv4 or IPv6, and on Linux ended with its command",
    Effect.fnUntraced(function* leavesThePortOf() {
      const box = yield* Effect.promise(
        async () =>
          await nativeSandbox({
            network: { allow: ["127.0.0.1"] },
            dir: kept,
          }).create({})
      );

      const { stdout } = yield* Effect.promise(
        async () => await box.process.exec('printf %s "$HTTP_PROXY"')
      );

      const { port } = new URL(stdout);

      yield* leaveTheGroup(
        box,
        [
          "while [ ! -e steal-go ]; do sleep 0.05; done",
          `${throughProxy("127.0.0.1", port)} > steal-v4.txt`,
          `${throughProxy("[::1]", port)} > steal-v6.txt`,
          "echo done > steal-finished.txt",
        ].join("; ")
      );

      yield* Effect.promise(async () => {
        await box.destroy();
      });

      const v4 = yield* startUpstream("127.0.0.1", "stolen", Number(port)).pipe(
        Effect.option
      );

      const v6 = yield* startUpstream("::1", "stolen", Number(port));

      yield* onHost(
        Effect.gen(function* go() {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;

          yield* fs.writeFileString(path.join(kept, "steal-go"), "");
        })
      );

      if (isLinux) {
        yield* Effect.sleep("500 millis");
      }

      const finished = isLinux ? "" : "done\n";

      expect(
        yield* eventually(
          readHostFile(`${kept}/steal-finished.txt`),
          (text) => text === finished,
          "1 second"
        )
      ).toBe(finished);

      expect({
        reached:
          (yield* v6.seen) + (Option.isSome(v4) ? yield* v4.value.seen : 0),
        v4Taken: Option.isSome(v4),
        viaV4: yield* readHostFile(`${kept}/steal-v4.txt`),
        viaV6: yield* readHostFile(`${kept}/steal-v6.txt`),
      }).toStrictEqual({
        reached: 0,
        v4Taken: isLinux,
        viaV4: isLinux ? "" : "000",
        viaV6: isLinux ? "" : "000",
      });
    })
  );

  describe("in a test of another Vitest run", () => {
    let pidFile: string;
    let output: string;

    beforeAll(
      Effect.fnUntraced(function* setUp() {
        pidFile = `${kept}/timed-out.pid`;

        output = yield* runTimedOutFixture(pidFile);
      }),
      60_000
    );

    it.live(
      "stops when the test that started it runs past its time limit",
      Effect.fnUntraced(function* stopsWhenTheTest() {
        const pids = yield* stopWhenScopeCloses(
          readHostFile(pidFile).pipe(
            Effect.map((text) => text.split(" ").filter(Boolean).map(processId))
          )
        );

        expect(pids).toHaveLength(isLinux ? 0 : 1);

        expect(output).toContain("Test timed out in 100ms");

        expect(
          yield* eventually(
            Effect.sync(() => pids.filter(isRunning)),
            (running) => running.length === 0,
            "1 second"
          )
        ).toStrictEqual([]);
      })
    );
  });
});
