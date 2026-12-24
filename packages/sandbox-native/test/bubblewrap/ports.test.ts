import { describe, expect, it } from "@effect/vitest";
import type { SandboxHandle } from "@tanstack/ai-sandbox";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { isLinux } from "../platform.test-utils.ts";
import { eventually, startUpstream } from "../sandbox.test-utils.ts";
import {
  clientOf,
  connect,
  node,
  outputOf,
  rawServer,
  sandboxWith,
  serve,
} from "../sandbox/ports.test-utils.ts";

const socket = "/run/tanstack-sandbox-ports";

const published = 3000;

const sendToSocket = `
const socket = require("node:net").connect(process.argv[1]);
let received = "";
socket.on("data", (chunk) => { received += chunk; });
socket.on("error", () => undefined);
socket.on("close", () => console.log(JSON.stringify(received)));
socket.write(process.argv[2]);`;

const pretendRelay = `
const { connect } = require("node:net");
const [path, name] = process.argv.slice(1);
const control = connect(path);
let received = "";
control.write("relay\\r\\n\\r\\n");
control.on("data", (chunk) => {
  const lines = (received + chunk).split("\\r\\n\\r\\n");
  received = lines.pop();
  for (const line of lines) {
    console.log(line.replace(/[\\da-f-]{36}/, "ID"));
    const [word, id] = line.split(" ");
    if (word === "open") connect(path).end("join " + id + "\\r\\n\\r\\n" + name);
  }
});`;

const fillRelays = `
const { connect } = require("node:net");
const add = () => connect(process.argv[1])
  .once("data", add)
  .once("close", () => console.log("full"))
  .write("relay\\r\\n\\r\\n");
add();`;

const answerOf = (box: SandboxHandle) =>
  connect(box, published).pipe(
    Effect.flatMap(clientOf),
    Effect.flatMap((client) => client.readAll)
  );

const pretend = Effect.fnUntraced(function* pretend(
  box: SandboxHandle,
  name: string
) {
  const { stdout } = yield* Effect.promise(
    async () => await box.process.spawn(node(pretendRelay, socket, name))
  );

  return Stream.fromAsyncIterable(
    stdout,
    (cause) => new Error("the output of the relay failed", { cause })
  ).pipe(Stream.splitLines);
});

describe.skipIf(!isLinux)("publishPorts under bubblewrap", () => {
  it.live(
    "gives a command the socket of the ports only with a published port, and lets it not replace the socket",
    Effect.fnUntraced(function* givesTheSocket() {
      const look = `[ -S ${socket} ] && echo there; rm -f ${socket} && echo removed; [ -S ${socket} ] && echo kept; :`;

      expect([
        yield* outputOf(yield* sandboxWith({}), look),
        yield* outputOf(
          yield* sandboxWith({ publishPorts: [published] }),
          look
        ),
      ]).toStrictEqual(["removed\n", "there\nkept\n"]);
    })
  );

  it.live.each<{
    readonly messageTo: (host: string) => string;
    readonly name: string;
  }>([
    {
      messageTo: (host) => `CONNECT ${host} HTTP/1.1\r\nHost: ${host}\r\n\r\n`,
      name: "a request for a tunnel",
    },
    {
      messageTo: (host) =>
        `GET http://${host}/ HTTP/1.1\r\nHost: ${host}\r\n\r\n`,
      name: "a request for the proxy",
    },
    {
      messageTo: (host) =>
        `open 6f0c1f5e-3c39-4b1e-9d53-0a3f6a1f9d11 ${host.split(":")[1]}\r\n\r\n`,
      name: "the message of the host",
    },
  ])(
    "opens nothing on the host to a command that sends $name to the socket",
    Effect.fnUntraced(function* opensNothing({ messageTo }) {
      const upstream = yield* startUpstream("127.0.0.1", "from the host");

      const box = yield* sandboxWith({
        network: { allow: ["127.0.0.1"] },
        publishPorts: [published],
      });

      expect(
        yield* outputOf(
          box,
          node(sendToSocket, socket, messageTo(`127.0.0.1:${upstream.port}`))
        )
      ).toBe('""\n');

      expect(yield* upstream.seen).toBe(0);
    })
  );

  it.live(
    "gives a command that acts as a relay only the clients of its own sandbox",
    Effect.fnUntraced(function* givesOnlyOwnClients() {
      const hostile = yield* sandboxWith({ publishPorts: [published] });
      const other = yield* sandboxWith({ publishPorts: [published] });

      const said = yield* pretend(hostile, "hostile");

      expect(
        yield* eventually(
          answerOf(hostile),
          (text) => text !== "",
          "10 seconds"
        )
      ).toBe("hostile");

      expect(yield* said.pipe(Stream.take(2), Stream.runCollect)).toStrictEqual(
        ["ready", `open ID ${published}`]
      );

      expect(yield* answerOf(other)).toBe("");

      yield* serve(other, rawServer, published, "127.0.0.1", "own");

      const client = yield* clientOf(yield* connect(other, published));

      expect(yield* client.readUntil((text) => text === "own")).toBe("own");
    })
  );

  it.live(
    "still runs commands after a command took every place for a relay",
    Effect.fnUntraced(function* stillRunsCommands() {
      const box = yield* sandboxWith({ publishPorts: [published] });

      const { stdout } = yield* Effect.promise(
        async () => await box.process.spawn(node(fillRelays, socket))
      );

      const full = yield* Stream.fromAsyncIterable(
        stdout,
        (cause) => new Error("the output of the relays failed", { cause })
      ).pipe(Stream.take(1), Stream.mkString);

      expect(full).toBe("full\n");

      expect(yield* outputOf(box, "echo ran")).toBe("ran\n");
    })
  );
});
