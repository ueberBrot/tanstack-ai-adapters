import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { seatbeltSandbox } from "../../src/seatbelt.ts";
import {
  hostWithCommands,
  isRunning,
  leaveTheGroup,
  onHost,
  startUpstream,
} from "./seatbelt.test-utils.ts";

const onMacos = process.platform === "darwin";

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
      const repository = path.resolve(here, "../../../..");

      return yield* spawner.string(
        ChildProcess.make(
          path.join(repository, "node_modules/.bin/vp"),
          [
            "test",
            "run",
            "--testTimeout",
            "1000",
            path.join(here, "timed-out.test.ts"),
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

describe.skipIf(!onMacos)("a process that leaves its group", () => {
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

  it("leaves the port of its closed channel to no other listener, over IPv4 or IPv6", async () => {
    const box = await seatbeltSandbox({
      network: { allow: ["127.0.0.1"] },
      dir: kept,
    }).create({});

    const { stdout } = await box.process.exec('printf %s "$HTTP_PROXY"');

    const { port } = new URL(stdout);

    await box.process.exec(
      leaveTheGroup(
        [
          "echo $$ > steal.pid",
          "while [ ! -e steal-go ]; do sleep 0.05; done",
          `${throughProxy("127.0.0.1", port)} > steal-v4.txt`,
          `${throughProxy("[::1]", port)} > steal-v6.txt`,
          "echo done > steal-finished.txt",
        ].join("; ")
      )
    );

    await expect
      .poll(async () => await readHostFile(`${kept}/steal.pid`))
      .not.toBe("");

    const pid = Number(await readHostFile(`${kept}/steal.pid`));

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
      await expect
        .poll(async () => await readHostFile(`${kept}/steal-finished.txt`))
        .toBe("done\n");

      expect({
        reached: v6.seen() + (v4?.seen() ?? 0),
        v4Taken: v4 !== undefined,
        viaV4: await readHostFile(`${kept}/steal-v4.txt`),
        viaV6: await readHostFile(`${kept}/steal-v6.txt`),
      }).toStrictEqual({
        reached: 0,
        v4Taken: false,
        viaV4: "000",
        viaV6: "000",
      });
    } finally {
      if (isRunning(pid)) {
        process.kill(pid, "SIGKILL");
      }

      await v4?.close();

      await v6.close();
    }
  });

  it("stops when the test that started it runs past its time limit", async () => {
    const pidFile = `${kept}/timed-out.pid`;

    const output = await runTimedOutFixture(pidFile);

    const pid = Number(await readHostFile(pidFile));

    try {
      expect(output).toContain("Test timed out in 1000ms");

      await expect.poll(() => isRunning(pid)).toBeFalsy();
    } finally {
      if (isRunning(pid)) {
        process.kill(pid, "SIGKILL");
      }
    }
  });
});
