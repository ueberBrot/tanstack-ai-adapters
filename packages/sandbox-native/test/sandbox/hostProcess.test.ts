import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as NodePath from "@effect/platform-node-shared/NodePath";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import { isLinux, isSupported } from "../platform.test-utils.ts";
import {
  plainHttpUrl,
  startUpstream,
  untilTestEnds,
} from "../sandbox.test-utils.ts";

const platform = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer))
);

const fixture = (name: string) =>
  Effect.runSync(
    Path.Path.pipe(
      Effect.flatMap((path) =>
        path.fromFileUrl(new URL(`../fixtures/${name}`, import.meta.url))
      ),
      Effect.provide(NodePath.layer)
    )
  );

const bunInstalled = await Effect.runPromise(
  ChildProcessSpawner.ChildProcessSpawner.pipe(
    Effect.flatMap((spawner) =>
      spawner.exitCode(ChildProcess.make("bun", ["--version"]))
    ),
    Effect.isSuccess,
    Effect.provide(platform)
  )
);

const outputOf = async (
  command: string,
  name: string,
  timeout: Duration.Input,
  env: Readonly<Record<string, string>> = {}
) =>
  await Effect.runPromise(
    Effect.gen(function* runHost() {
      const host = yield* ChildProcess.make(command, [fixture(name)], {
        env,
        extendEnv: true,
        stderr: "inherit",
      });

      const [output, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(host.stdout)), host.exitCode],
        { concurrency: "unbounded" }
      );

      if (exitCode !== 0) {
        return yield* Effect.die(
          new Error(`${command} exited with code ${exitCode}`)
        );
      }

      return output;
    }).pipe(Effect.scoped, Effect.timeout(timeout), Effect.provide(platform))
  );

const runtimes = [
  { command: process.execPath, name: "Node.js" },
  ...(bunInstalled ? [{ command: "bun", name: "Bun" }] : []),
];

describe.each(runtimes)("proxy in a $name host process", ({ command }) => {
  let output = "";

  beforeAll(async () => {
    output = await outputOf(command, "hostProcess.ts", "9 seconds");
  });

  it("tunnels over TCP and a Unix socket and refuses a loopback name", () => {
    expect(output).toBe("tcp ping\nunix ping\nloopback name 403\n");
  });
});

describe.skipIf(!isSupported).each(runtimes)(
  "the native sandbox in a $name host process",
  ({ command }) => {
    let output = "";

    beforeAll(async () => {
      output = await outputOf(command, "sandboxHost.ts", "20 seconds");
    });

    it("runs a sandboxed command, reads its file and exits on its own", () => {
      expect(output).toBe("42 42\n");
    });
  }
);

describe.skipIf(!isSupported).each(runtimes)(
  "a native sandbox that nobody destroys in a $name host process",
  ({ command }) => {
    it("keeps the process while a command waits for an answer, and lets it exit after the command", async () => {
      const folder = await untilTestEnds(
        FileSystem.FileSystem.pipe(
          Effect.flatMap((fs) => fs.makeTempDirectoryScoped())
        )
      );

      const upstream = await startUpstream("127.0.0.1", "answered");

      try {
        await expect(
          outputOf(command, "undestroyedHost.ts", "4 seconds", {
            HOST_BASE_DIR: folder,
            HOST_URL: plainHttpUrl(`127.0.0.1:${upstream.port}`),
            XDG_STATE_HOME: folder,
          })
        ).resolves.toBe("answered\n");
      } finally {
        await upstream.close();
      }
    });
  }
);

describe.skipIf(!isSupported).each(runtimes)(
  "a tool bridge with network.allowLocalBinding in a $name host process",
  ({ command }) => {
    let output = "";

    beforeAll(async () => {
      output = await outputOf(command, "bridgeHost.ts", "20 seconds");
    });

    it("answers a command through the proxy and on its own loopback port", () => {
      expect(output).toBe("echo-ok\necho-ok\n");
    });
  }
);

describe.skipIf(!isSupported).each(runtimes)(
  "fs.watch on the volume of the system in a $name host process",
  ({ command }) => {
    let output = "";

    beforeAll(async () => {
      output = await outputOf(command, "watchCase.ts", "20 seconds");
    });

    it("reports no name under a denied folder written in another case, and events of a folder named in another case, or the opposite on Linux, where case tells paths apart", () => {
      expect(JSON.parse(output)).toStrictEqual({
        deniedName: isLinux,
        otherCase: !isLinux,
      });
    });
  }
);
