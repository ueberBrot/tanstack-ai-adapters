import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { seatbeltSandbox } from "../../src/Seatbelt.ts";
import { closedPort } from "../net/sharedProxy.test-utils.ts";
import {
  eventually,
  leaveTheGroup,
  plainHttpUrl,
  tunnelThrough,
} from "../sandbox.test-utils.ts";
import {
  clientOf,
  connect,
  listenOnce,
  node,
  outputOf,
  rawServer,
  sandboxWith,
} from "../sandbox/ports.test-utils.ts";

const bindDatagram = `
const socket = require("node:dgram").createSocket("udp4");
socket.on("error", ({ code }) => console.log(code));
socket.bind(Number(process.argv[1]), "127.0.0.1", () => {
  console.log("listens");
  socket.close();
});`;

describe.skipIf(process.platform !== "darwin")(
  "publishPorts under Seatbelt",
  () => {
    it.live(
      "lets a command listen on the published TCP port, and on no UDP port",
      Effect.fnUntraced(function* listensOnThePort() {
        const port = yield* closedPort;
        const box = yield* sandboxWith({ publishPorts: [port] });

        expect(
          yield* outputOf(
            box,
            [node(listenOnce, port), node(bindDatagram, port)].join("; ")
          )
        ).toBe("listens\nEPERM\n");
      })
    );

    it.live(
      "refuses the port of another sandbox's proxy",
      Effect.fnUntraced(function* refusesAProxyPort() {
        const box = yield* sandboxWith({});

        const port = Number(
          new URL((yield* outputOf(box, 'echo "$HTTP_PROXY"')).trim()).port
        );

        const refusal = yield* Effect.tryPromise({
          catch: String,
          try: async () =>
            await seatbeltSandbox({ publishPorts: [port] }).create({}),
        }).pipe(Effect.flip);

        expect(refusal).toContain(
          `port ${port} of publishPorts belongs to the proxy or a tool bridge of another sandbox`
        );
      })
    );

    it.live(
      "keeps the port of a process that outlives destroy(), and no proxy tunnels to it",
      Effect.fnUntraced(function* keepsThePort() {
        const port = yield* closedPort;
        const box = yield* sandboxWith({ publishPorts: [port] });

        yield* leaveTheGroup(box, node(rawServer, port, "127.0.0.1", "left"));

        const { url } = yield* connect(box, port);

        const greeting = clientOf({ url }).pipe(
          Effect.flatMap((client) => client.readUntil((text) => text !== ""))
        );

        expect(
          yield* eventually(greeting, (text) => text === "left", "10 seconds")
        ).toBe("left");

        yield* Effect.promise(async () => {
          await box.destroy();
        });

        expect(yield* greeting).toBe("left");

        const other = yield* sandboxWith({
          network: { allow: ["127.0.0.1"] },
        });

        const authority = `127.0.0.1:${port}`;

        expect(
          yield* outputOf(
            other,
            tunnelThrough(authority, plainHttpUrl(authority), "left")
          )
        ).toBe("HTTP/1.1 403 Forbidden blocked\n");
      })
    );
  }
);
