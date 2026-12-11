import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as NodePath from "@effect/platform-node-shared/NodePath";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";
import { beforeAll, describe, expect, it } from "vite-plus/test";

const platform = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer))
);

const fixture = Effect.runSync(
  Path.Path.pipe(
    Effect.flatMap((path) =>
      path.fromFileUrl(new URL("host-process.fixture.ts", import.meta.url))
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

const outputOf = async (command: string) =>
  await Effect.runPromise(
    Effect.gen(function* runHost() {
      const host = yield* ChildProcess.make(command, [fixture], {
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
    }).pipe(
      Effect.scoped,
      Effect.timeout("9 seconds"),
      Effect.provide(platform)
    )
  );

describe.each([
  { command: process.execPath, name: "Node.js" },
  ...(bunInstalled ? [{ command: "bun", name: "Bun" }] : []),
])("proxy in a $name host process", ({ command }) => {
  let output = "";

  beforeAll(async () => {
    output = await outputOf(command);
  });

  it("tunnels over TCP and a Unix socket and refuses a loopback name", () => {
    expect(output).toBe("tcp ping\nunix ping\nloopback name 403\n");
  });
});
