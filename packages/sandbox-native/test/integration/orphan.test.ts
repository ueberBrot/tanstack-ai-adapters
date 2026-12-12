import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { seatbeltSandbox } from "../../src/seatbelt.ts";
import {
  isRunning,
  onHost,
  plainHttpUrl,
  startUpstream,
} from "./seatbelt.test-utils.ts";

const onMacos = process.platform === "darwin";

const escapedQuote = String.raw`'\''`;

const quote = (text: string) => `'${text.replaceAll("'", escapedQuote)}'`;

const leaveTheGroup = (script: string) =>
  `perl -MPOSIX -e 'my $c = fork; if ($c) { waitpid($c, 0); exit } POSIX::setsid(); exit if fork; exec "/bin/sh", "-c", $ARGV[0]' ${quote(script)} < /dev/null > /dev/null 2>&1`;

const throughProxy = (host: string, port: string) =>
  `curl -s -o /dev/null -w '%{http_code}' --max-time 3 -x http://${host}:${port} http://example.invalid/`;

const readHostFile = async (file: string) =>
  await onHost(
    Effect.gen(function* read() {
      const fs = yield* FileSystem.FileSystem;

      return (yield* fs.exists(file)) ? yield* fs.readFileString(file) : "";
    })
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

  it("outlives destroy() with setsid but reaches no proxy channel after it", async () => {
    const upstream = await startUpstream("127.0.0.1", "reached");

    const url = plainHttpUrl(`127.0.0.1:${upstream.port}`, "/orphan");

    const box = await seatbeltSandbox({
      network: { allow: ["127.0.0.1"] },
      dir: kept,
    }).create({});

    const curl = (flags: string) =>
      `curl -s -o /dev/null -w '%{http_code}' --max-time 3 ${flags} ${quote(url)}`;

    await box.process.exec(
      leaveTheGroup(
        [
          "echo $$ > orphan.pid",
          "while [ ! -e go ]; do sleep 0.05; done",
          `${curl("")} > via-proxy.txt`,
          `${curl("--noproxy '*'")} > direct.txt`,
          "echo done > finished.txt",
        ].join("; ")
      )
    );

    await expect
      .poll(async () => await readHostFile(`${kept}/orphan.pid`))
      .not.toBe("");

    const pid = Number(await readHostFile(`${kept}/orphan.pid`));

    await box.destroy();

    const aliveAfterDestroy = isRunning(pid);

    await onHost(
      Effect.gen(function* go() {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        yield* fs.writeFileString(path.join(kept, "go"), "");
      })
    );

    try {
      await expect
        .poll(async () => await readHostFile(`${kept}/finished.txt`))
        .toBe("done\n");

      expect({
        aliveAfterDestroy,
        direct: await readHostFile(`${kept}/direct.txt`),
        reached: upstream.seen(),
        viaProxy: await readHostFile(`${kept}/via-proxy.txt`),
      }).toStrictEqual({
        aliveAfterDestroy: true,
        direct: "000",
        reached: 0,
        viaProxy: "000",
      });
    } finally {
      if (isRunning(pid)) {
        process.kill(pid, "SIGKILL");
      }

      await upstream.close();
    }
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
});
