import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import { describe, expect, it } from "@effect/vitest";
import { chat } from "@tanstack/ai";
import { defineSandbox, getSandbox, withSandbox } from "@tanstack/ai-sandbox";
import { fakeText } from "@tanstack/ai/testing";
import { uuidV4Unsafe } from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";

import { untilClosed } from "../../src/net/http/stream.ts";
import { quote } from "../native.test-utils.ts";
import { closedPort } from "../net/sharedProxy.test-utils.ts";
import {
  isLinux,
  isSupported,
  native,
  nativeSandbox,
} from "../platform.test-utils.ts";
import {
  destroyWhenScopeCloses,
  hostWithCommands,
  plainHttpUrl,
  recordOf,
  tunnelThrough,
} from "../sandbox.test-utils.ts";
import {
  clientOf,
  connect,
  connectOnce,
  listenOnce,
  node,
  outputOf,
  rawServer,
  refusalOf,
  sandboxWith,
  serve,
  webServer,
} from "./ports.test-utils.ts";

const textAt = (url: string, body?: string) =>
  Effect.promise(async () => {
    const response = await fetch(
      url,
      body === undefined ? {} : { method: "POST", body }
    );

    return await response.text();
  });

const emptyFolder = FileSystem.FileSystem.pipe(
  Effect.flatMap((fs) => fs.makeTempDirectoryScoped()),
  Effect.provide(NodeFileSystem.layer)
);

const deniesNetwork = {
  policy: { capabilities: { network: "deny" } },
} as const;

const loopbacks = isLinux ? ["127.0.0.1", "::1", "0.0.0.0"] : ["127.0.0.1"];

const RecordJson = Schema.fromJsonString(
  Schema.StructWithRest(
    Schema.Struct({
      networkGrant: Schema.Record(Schema.String, Schema.Unknown),
    }),
    [Schema.Record(Schema.String, Schema.Unknown)]
  )
);

const forgetPorts = Effect.fnUntraced(function* forgetPorts(id: string) {
  const { networkGrant, ...record } = yield* Schema.decodeEffect(RecordJson)(
    yield* recordOf(id)
  );

  const { publishPorts, ...earlier } = networkGrant;

  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  yield* spawner.string(
    ChildProcess.make("/bin/sh", [
      "-c",
      native.writeRecord(
        quote(id),
        JSON.stringify({ ...record, networkGrant: earlier })
      ),
    ])
  );

  return publishPorts;
}, Effect.provide(hostWithCommands));

describe.skipIf(!isSupported)("ports.connect()", () => {
  it.live.each(loopbacks)(
    "reaches a web server on %s that a command starts after connect(), with many requests at once",
    Effect.fnUntraced(function* reachesAWebServer(host) {
      const port = yield* closedPort;
      const box = yield* sandboxWith({ publishPorts: [port] });
      const { url } = yield* connect(box, port);

      expect(box.capabilities.ports).toBeTruthy();

      expect(url).toMatch(
        isLinux
          ? /^http:\/\/127\.0\.0\.1:\d+$/u
          : new RegExp(`^http://127\\.0\\.0\\.1:${port}$`, "u")
      );

      yield* serve(box, webServer, port, host);

      const answers = yield* Effect.forEach(
        Array.from({ length: 30 }, (_, index) => index),
        (index) => textAt(`${url}/${index}`, "x".repeat(index)),
        { concurrency: "unbounded" }
      );

      expect(answers).toStrictEqual(
        answers.map((_, index) => `/${index} ${"x".repeat(index)}`)
      );

      expect((yield* connect(box, port)).url).toBe(url);
    })
  );

  it.live(
    "keeps a WebSocket open while its server sends",
    Effect.fnUntraced(function* keepsAWebSocketOpen() {
      const port = yield* closedPort;
      const box = yield* sandboxWith({ publishPorts: [port] });

      yield* serve(box, webServer, port, "127.0.0.1");

      const { url } = yield* connect(box, port);

      const socket = yield* Socket.makeWebSocket(
        url.replace("http", "ws")
      ).pipe(Effect.provide(Socket.layerWebSocketConstructorGlobal));

      const pull = untilClosed(yield* Socket.readerBytes(socket));

      const received = yield* Stream.fromPull(Effect.succeed(pull)).pipe(
        Stream.decodeText,
        Stream.mkString
      );

      expect(received).toBe("12345");
    })
  );

  it.live(
    "carries raw bytes in both directions and the half-close of the client",
    Effect.fnUntraced(function* carriesRawBytes() {
      const port = yield* closedPort;
      const box = yield* sandboxWith({ publishPorts: [port] });

      yield* serve(box, rawServer, port, "127.0.0.1", "hello");

      const client = yield* clientOf(yield* connect(box, port));

      expect(yield* client.readUntil((text) => text === "hello")).toBe("hello");

      yield* client.sendAndEnd("x".repeat(1_000_000));

      expect(yield* client.readAll).toBe("hello read 1000000");
    })
  );

  it.live(
    "reaches a server of an older command, closes its clients when it ends, and reaches the next one",
    Effect.fnUntraced(function* reachesAnOlderCommand() {
      const port = yield* closedPort;
      const box = yield* sandboxWith({ publishPorts: [port] });

      yield* serve(box, rawServer, port, "127.0.0.1", "older");

      yield* Effect.promise(async () => await box.process.spawn("sleep 60"));

      const { url } = yield* connect(box, port);
      const client = yield* clientOf({ url });

      expect(yield* client.readUntil((text) => text === "older")).toBe("older");

      yield* client.send("stop");

      expect(yield* client.readAll).toBe("older");

      yield* serve(box, rawServer, port, "127.0.0.1", "newer");

      const next = yield* clientOf({ url });

      expect(yield* next.readUntil((text) => text === "newer")).toBe("newer");
    })
  );

  it.live(
    "resolves when no server listens, and gives a client no answer",
    Effect.fnUntraced(function* resolvesWithoutAServer() {
      const port = yield* closedPort;
      const box = yield* sandboxWith({ publishPorts: [port] });

      yield* Effect.promise(async () => await box.process.spawn("sleep 60"));

      const { url } = yield* connect(box, port);

      const answer = clientOf({ url }).pipe(
        Effect.flatMap((client) => client.readAll),
        Effect.orElseSucceed(() => "refused")
      );

      expect(yield* answer).toBe(isLinux ? "" : "refused");
    })
  );

  it.live(
    "refuses a port that is not published, and names the option",
    Effect.fnUntraced(function* refusesAnUnlistedPort() {
      const port = yield* closedPort;
      const other = yield* closedPort;
      const box = yield* sandboxWith({ publishPorts: [port] });

      const stdout = yield* outputOf(box, node(listenOnce, other));

      expect(stdout).toBe(isLinux ? "listens\n" : "EPERM\n");

      expect(yield* refusalOf(box, other)).toBe(
        `PortNotOpen: ${native.name}: port ${other} is not published. Pass publishPorts: [${other}] to ${native.name}Sandbox() to reach it from the host.`
      );
    })
  );

  it.live.each([{}, { publishPorts: [] }])(
    "is not supported with the options %o",
    Effect.fnUntraced(function* isNotSupported(options) {
      const box = yield* sandboxWith(options);

      expect(box.capabilities.ports).toBeFalsy();

      expect(yield* refusalOf(box, 3000)).toContain(
        'does not support the "ports" capability'
      );
    })
  );

  it.live(
    "opens no port when the policy denies network, and says so",
    Effect.fnUntraced(function* opensNoPort() {
      const port = yield* closedPort;

      const box = yield* destroyWhenScopeCloses(
        async () =>
          await nativeSandbox({ publishPorts: [port] }).create(deniesNetwork)
      );

      const stdout = yield* outputOf(box, node(listenOnce, port));

      expect(stdout).toBe(isLinux ? "listens\n" : "EPERM\n");

      expect(yield* refusalOf(box, port)).toBe(
        `PortNotOpen: ${native.name}: port ${port} is not open, because the policy of this sandbox denies network`
      );
    })
  );

  it.live(
    "rejects after destroy(), which closes the port and its clients",
    Effect.fnUntraced(function* rejectsAfterDestroy() {
      const port = yield* closedPort;
      const box = yield* sandboxWith({ publishPorts: [port] });

      yield* serve(box, rawServer, port, "127.0.0.1", "hello");

      const { url } = yield* connect(box, port);
      const client = yield* clientOf({ url });

      yield* client.readUntil((text) => text === "hello");

      yield* Effect.promise(async () => {
        await box.destroy();
      });

      expect(yield* client.readAll).toBe("hello");

      expect(yield* Effect.flip(clientOf({ url }))).toHaveProperty(
        "_tag",
        "SocketError"
      );

      expect(yield* refusalOf(box, port)).toContain("was destroyed");
    })
  );

  it.live(
    "rejects with the reason of a signal that is aborted",
    Effect.fnUntraced(function* rejectsWhenAborted() {
      const port = yield* closedPort;
      const box = yield* sandboxWith({ publishPorts: [port] });

      const signal = AbortSignal.abort(new Error("stopped"));

      expect(yield* refusalOf(box, port, { signal })).toBe("Error: stopped");
    })
  );

  it.live(
    "opens nothing to another sandbox through its proxy, also with loopback on network.allow",
    Effect.fnUntraced(function* opensNothingToAnother() {
      const port = yield* closedPort;
      const box = yield* sandboxWith({ publishPorts: [port] });

      yield* serve(box, webServer, port, "127.0.0.1");

      const { url } = yield* connect(box, port);
      const { host } = new URL(url);

      expect(yield* textAt(`${url}/marker`)).toBe("/marker ");

      const other = yield* sandboxWith({
        network: { allow: ["127.0.0.1", "localhost"] },
      });

      const stdout = yield* outputOf(
        other,
        [
          tunnelThrough(host, plainHttpUrl(host, "/marker"), "/marker "),
          node(connectOnce, new URL(url).port),
        ].join("; ")
      );

      expect(stdout).toBe("HTTP/1.1 403 Forbidden blocked\nrefused\n");
    })
  );

  it.live.each([
    { after: [], opens: false },
    { after: ["port", "other"], opens: false },
    { after: ["port", "port"], opens: true },
  ] as const)(
    "opens a sandbox by its id only with the ports of create(), with $after: $opens",
    Effect.fnUntraced(function* resumesWithThePorts({ after, opens }) {
      const baseDir = yield* emptyFolder;
      const ports = { other: yield* closedPort, port: yield* closedPort };

      const kept = yield* sandboxWith({ baseDir, publishPorts: [ports.port] });

      const resumed = yield* destroyWhenScopeCloses(
        async () =>
          await nativeSandbox({
            baseDir,
            publishPorts: after.map((name) => ports[name]),
          }).resume({ id: kept.id })
      );

      expect(resumed !== null).toBe(opens);
    })
  );

  it.live(
    "takes the record of an earlier version as one without ports",
    Effect.fnUntraced(function* takesAnEarlierRecord() {
      const baseDir = yield* emptyFolder;
      const port = yield* closedPort;
      const box = yield* sandboxWith({ baseDir, publishPorts: [port] });

      expect(yield* forgetPorts(box.id)).toStrictEqual([port]);

      const resume = (publishPorts: readonly number[]) =>
        destroyWhenScopeCloses(
          async () =>
            await nativeSandbox({ baseDir, publishPorts }).resume({
              id: box.id,
            })
        );

      expect(yield* resume([port])).toBeNull();

      expect(yield* resume([])).not.toBeNull();
    })
  );

  it.live(
    "reaches a server that an adapter starts in the sandbox of chat()",
    Effect.fnUntraced(function* reachesTheServerOfARun() {
      const port = yield* closedPort;
      const adapter = fakeText();

      adapter.setResponses([
        async ({ request: { capabilities } }) => {
          if (capabilities === undefined) {
            return { error: "chat() gave the adapter no capabilities" };
          }

          const box = getSandbox(capabilities);

          const server = await box.process.spawn(
            node(webServer, port, "127.0.0.1")
          );

          await server.stdout[Symbol.asyncIterator]().next();

          const { url } = await box.ports.connect(port);

          const response = await fetch(`${url}/chat`);

          return { text: await response.text() };
        },
      ]);

      const { text } = yield* Effect.promise(
        async () =>
          await chat({
            messages: [{ content: "Start the server.", role: "user" }],
            middleware: [
              withSandbox(
                defineSandbox({
                  fileEvents: false,
                  id: "native-ports",
                  lifecycle: { destroyOnComplete: true, snapshot: "none" },
                  provider: nativeSandbox({ publishPorts: [port] }),
                  workspace: { source: { type: "none" } },
                })
              ),
            ],
            stream: false,
            threadId: uuidV4Unsafe(),
            adapter,
          })
      );

      expect(text).toBe("/chat ");
    })
  );
});
