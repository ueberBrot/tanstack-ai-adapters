import type { SandboxHandle } from "@tanstack/ai-sandbox";
import * as Effect from "effect/Effect";
import * as NetAddress from "effect/net/NetAddress";
import * as Stream from "effect/Stream";

import { quote } from "../native.test-utils.ts";
import { openClient } from "../net/sharedProxy.test-utils.ts";
import { nativeSandbox } from "../platform.test-utils.ts";
import type { NativeSandboxOptions } from "../platform.test-utils.ts";
import { destroyWhenScopeCloses } from "../sandbox.test-utils.ts";

export const webServer = `
const { createHash } = require("node:crypto");
const server = require("node:http").createServer((request, response) => {
  request.toArray().then((parts) => response.end(request.url + " " + Buffer.concat(parts)));
});
server.on("upgrade", ({ headers }, socket) => {
  const accept = createHash("sha1")
    .update(headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
    .digest("base64");
  socket.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\n" +
    "Sec-WebSocket-Accept: " + accept + "\\r\\n\\r\\n");
  let sent = 0;
  const timer = setInterval(() => {
    sent += 1;
    socket.write(Buffer.from([0x81, 1, 48 + sent]));
    if (sent === 5) {
      clearInterval(timer);
      socket.end(Buffer.from([0x88, 2, 3, 232]));
    }
  }, 100);
  socket.on("error", () => clearInterval(timer));
});
server.listen(Number(process.argv[1]), process.argv[2], () => console.log("listens"));`;

export const rawServer = `
require("node:net").createServer({ allowHalfOpen: true }, (socket) => {
  let text = "";
  socket.write(process.argv[3]);
  socket.on("data", (chunk) => {
    text += chunk;
    if (text === "stop") process.exit();
  });
  socket.on("end", () => socket.end(" read " + text.length));
}).listen(Number(process.argv[1]), process.argv[2], () => console.log("listens"));`;

export const listenOnce = `
const server = require("node:net").createServer();
server.on("error", ({ code }) => console.log(code));
server.listen(Number(process.argv[1]), "127.0.0.1", () => {
  console.log("listens");
  server.close();
});`;

export const connectOnce = `
const socket = require("node:net").connect(Number(process.argv[1]), "127.0.0.1");
socket.on("error", () => console.log("refused"));
socket.on("connect", () => {
  console.log("connected");
  socket.destroy();
});`;

export const node = (script: string, ...args: readonly (number | string)[]) =>
  ["node -e", quote(script), ...args.map(String).map(quote)].join(" ");

export const outputOf = (box: SandboxHandle, command: string) =>
  Effect.promise(async () => {
    const { stdout } = await box.process.exec(command);

    return stdout;
  });

export const serve = Effect.fnUntraced(function* serve(
  box: SandboxHandle,
  script: string,
  ...args: readonly (number | string)[]
) {
  const server = yield* Effect.promise(
    async () => await box.process.spawn(node(script, ...args))
  );

  const said = yield* Stream.fromAsyncIterable(
    server.stdout,
    (cause) => new Error("the output of the server failed", { cause })
  ).pipe(Stream.take(1), Stream.mkString);

  return said.includes("listens")
    ? server
    : yield* Effect.die(new Error(`the server said ${JSON.stringify(said)}`));
});

export const sandboxWith = (options: NativeSandboxOptions) =>
  destroyWhenScopeCloses(async () => await nativeSandbox(options).create({}));

export const connect = (box: SandboxHandle, port: number) =>
  Effect.promise(async () => await box.ports.connect(port));

export const refusalOf = (
  box: SandboxHandle,
  port: number,
  options: { readonly signal?: AbortSignal } = {}
) =>
  Effect.promise(async () => {
    try {
      const { url } = await box.ports.connect(port, options);

      return url;
    } catch (error) {
      return String(error);
    }
  });

export const clientOf = ({ url }: { readonly url: string }) =>
  openClient(
    NetAddress.inetAddressFromIpStringUnsafe(
      "127.0.0.1",
      Number(new URL(url).port)
    )
  );
