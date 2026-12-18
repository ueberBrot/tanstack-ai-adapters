import * as NodePath from "@effect/platform-node-shared/NodePath";
import { beforeAll, describe, expect, it } from "@effect/vitest";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Stream from "effect/Stream";

import { isLinux, isSupported } from "../platform.test-utils.ts";
import { runtimes } from "../runtimes.test-utils.ts";
import {
  hostWithCommands,
  plainHttpUrl,
  startUpstream,
  withHostFileSystem,
} from "../sandbox.test-utils.ts";

const fixture = (name: string) =>
  Path.Path.pipe(
    Effect.flatMap((path) =>
      path.fromFileUrl(new URL(`../fixtures/${name}`, import.meta.url))
    ),
    Effect.provide(NodePath.layer)
  );

const outputOf = Effect.fnUntraced(function* outputOf(
  command: string,
  name: string,
  timeout: Duration.Input,
  env: Readonly<Record<string, string>> = {}
) {
  return yield* Effect.gen(function* runHost() {
    const host = yield* ChildProcess.make(command, [yield* fixture(name)], {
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
  }).pipe(
    Effect.scoped,
    Effect.timeout(timeout),
    Effect.provide(hostWithCommands)
  );
});

describe.each(runtimes)("proxy in a $name host process", ({ command }) => {
  let output = "";

  beforeAll(
    Effect.fnUntraced(function* setUp() {
      output = yield* outputOf(command, "hostProcess.ts", "9 seconds");
    })
  );

  it("tunnels over TCP and a Unix socket and refuses a loopback name", () => {
    expect(output).toBe("tcp ping\nunix ping\nloopback name 403\n");
  });
});

describe.skipIf(!isSupported).each(runtimes)(
  "the native sandbox in a $name host process",
  ({ command }) => {
    let output = "";

    beforeAll(
      Effect.fnUntraced(function* setUp() {
        output = yield* outputOf(command, "sandboxHost.ts", "20 seconds");
      })
    );

    it("runs a sandboxed command, reads its file and exits on its own", () => {
      expect(output).toBe("42 42\n");
    });
  }
);

describe.each(runtimes)(
  "a proxy that nobody stops in a $name host process",
  ({ command }) => {
    it.live.each(["open", "closed"])(
      "lets the process exit with one %s channel, also when every time limit runs out before the first event",
      Effect.fnUntraced(function* letsTheProcessExit(channel) {
        expect(
          yield* outputOf(command, "lateHost.ts", "4 seconds", {
            HOST_CHANNEL: channel,
          })
        ).toBe(`${channel} channel\n`);
      })
    );
  }
);

describe.skipIf(!isSupported).each(runtimes)(
  "a native sandbox that nobody destroys in a $name host process",
  ({ command }) => {
    it.live(
      "keeps the process while a command waits for an answer, and lets it exit after the command",
      Effect.fnUntraced(function* keepsTheProcessWhile() {
        const folder = yield* withHostFileSystem(
          FileSystem.FileSystem.pipe(
            Effect.flatMap((fs) => fs.makeTempDirectoryScoped())
          )
        );

        const upstream = yield* startUpstream("127.0.0.1", "answered");

        expect(
          yield* outputOf(command, "undestroyedHost.ts", "4 seconds", {
            HOST_BASE_DIR: folder,
            HOST_URL: plainHttpUrl(`127.0.0.1:${upstream.port}`),
            XDG_STATE_HOME: folder,
          })
        ).toBe("answered\n");
      })
    );
  }
);

describe.skipIf(!isSupported).each(runtimes)(
  "a tool bridge with network.allowLocalBinding in a $name host process",
  ({ command }) => {
    let output = "";

    beforeAll(
      Effect.fnUntraced(function* setUp() {
        output = yield* outputOf(command, "bridgeHost.ts", "20 seconds");
      })
    );

    it("answers a command through the proxy and on its own loopback port", () => {
      expect(output).toBe("echo-ok\necho-ok\n");
    });
  }
);

describe.skipIf(!isSupported).each(runtimes)(
  "fs.watch on the volume of the system in a $name host process",
  ({ command }) => {
    let output = "";

    beforeAll(
      Effect.fnUntraced(function* setUp() {
        output = yield* outputOf(command, "watchCase.ts", "20 seconds");
      })
    );

    it("reports no name under a denied folder written in another case, and events of a folder named in another case, or the opposite on Linux, where case tells paths apart", () => {
      expect(JSON.parse(output)).toStrictEqual({
        deniedName: isLinux,
        otherCase: !isLinux,
      });
    });
  }
);
