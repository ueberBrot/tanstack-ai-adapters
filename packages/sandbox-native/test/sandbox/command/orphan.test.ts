import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  isLinux,
  isSupported,
  nativeSandbox,
} from "../../platform.test-utils.ts";
import {
  hostWithCommands,
  isRunning,
  leaveTheGroup,
  onHost,
  processId,
  startUpstream,
  stopWhenTestEnds,
} from "../../sandbox.test-utils.ts";

const throughProxy = (host: string, port: string) =>
  `curl -s -o /dev/null -w '%{http_code}' --max-time 3 -x http://${host}:${port} http://example.invalid/`;

const readHostFile = async (file: string) =>
  await onHost(
    Effect.gen(function* read() {
      const fs = yield* FileSystem.FileSystem;

      return (yield* fs.exists(file)) ? yield* fs.readFileString(file) : "";
    })
  );

const runTimedOutFixture = async (pidFile: string) =>
  await Effect.runPromise(
    Effect.gen(function* runFixture() {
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
    }).pipe(Effect.provide(hostWithCommands))
  );

describe.skipIf(!isSupported)("a process that leaves its group", () => {
  let kept = "";

  beforeAll(async () => {
    kept = await onHost(
      Effect.gen(function* makeKept() {
        const fs = yield* FileSystem.FileSystem;

        return yield* fs.realPath(
          yield* fs.makeTempDirectory({ prefix: "seatbelt-orphan-" })
        );
      })
    );
  });

  afterAll(async () => {
    await onHost(
      Effect.gen(function* removeKept() {
        const fs = yield* FileSystem.FileSystem;

        yield* fs.remove(kept, { force: true, recursive: true });
      })
    );
  });

  it("leaves the port of its closed channel to no other listener, over IPv4 or IPv6, and on Linux ended with its command", async () => {
    const box = await nativeSandbox({
      network: { allow: ["127.0.0.1"] },
      dir: kept,
    }).create({});

    const { stdout } = await box.process.exec('printf %s "$HTTP_PROXY"');

    const { port } = new URL(stdout);

    await leaveTheGroup(
      box,
      [
        "while [ ! -e steal-go ]; do sleep 0.05; done",
        `${throughProxy("127.0.0.1", port)} > steal-v4.txt`,
        `${throughProxy("[::1]", port)} > steal-v6.txt`,
        "echo done > steal-finished.txt",
      ].join("; ")
    );

    await box.destroy();

    const v4 = await startUpstream("127.0.0.1", "stolen", Number(port)).catch(
      () => {}
    );

    const v6 = await startUpstream("::1", "stolen", Number(port));

    await onHost(
      Effect.gen(function* go() {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        yield* fs.writeFileString(path.join(kept, "steal-go"), "");
      })
    );

    try {
      if (isLinux) {
        await Effect.runPromise(Effect.sleep("500 millis"));
      }

      await expect
        .poll(async () => await readHostFile(`${kept}/steal-finished.txt`))
        .toBe(isLinux ? "" : "done\n");

      expect({
        reached: v6.seen() + (v4?.seen() ?? 0),
        v4Taken: v4 !== undefined,
        viaV4: await readHostFile(`${kept}/steal-v4.txt`),
        viaV6: await readHostFile(`${kept}/steal-v6.txt`),
      }).toStrictEqual({
        reached: 0,
        v4Taken: isLinux,
        viaV4: isLinux ? "" : "000",
        viaV6: isLinux ? "" : "000",
      });
    } finally {
      await v4?.close();

      await v6.close();
    }
  });

  describe("in a test of another Vitest run", () => {
    let pidFile: string;
    let output: string;

    beforeAll(async () => {
      pidFile = `${kept}/timed-out.pid`;

      output = await runTimedOutFixture(pidFile);
    }, 60_000);

    it("stops when the test that started it runs past its time limit", async () => {
      const pids = await stopWhenTestEnds(
        readHostFile(pidFile).then((text) =>
          text.split(" ").filter(Boolean).map(processId)
        )
      );

      expect(pids).toHaveLength(isLinux ? 0 : 1);

      expect(output).toContain("Test timed out in 100ms");

      await expect.poll(() => pids.filter(isRunning)).toStrictEqual([]);
    });
  });
});
