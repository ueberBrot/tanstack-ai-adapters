import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { Listeners, makeSharedProxy } from "../../src/net/sharedProxy.ts";
import type { Listener } from "../../src/net/sharedProxy.ts";
import {
  connectRequest,
  echoServer,
  openClient,
  policyOf,
  requestStatus,
} from "../net/sharedProxy.test-utils.ts";

const tunnelThrough = (listener: Listener) =>
  Effect.gen(function* tunnelPing() {
    const echo = yield* echoServer;
    const proxy = yield* makeSharedProxy();
    const channel = yield* proxy.attach(policyOf("127.0.0.1"), listener);
    const client = yield* openClient(channel.address);

    yield* client.send(connectRequest(`127.0.0.1:${echo}`));

    const head = yield* client.readHead;

    yield* client.send("ping");

    const received = yield* client.readUntil((text) => text.endsWith("ping"));

    return received.slice(head.length);
  });

const program = Effect.gen(function* runInHost() {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped();
  const proxy = yield* makeSharedProxy();
  const channel = yield* proxy.attach(policyOf("localhost"), Listeners.Tcp());

  const socketPath = `${directory}/proxy.sock`;
  const overTcp = yield* tunnelThrough(Listeners.Tcp());
  const overUnix = yield* tunnelThrough(Listeners.Unix({ path: socketPath }));

  const loopbackName = yield* requestStatus(
    channel.address,
    connectRequest("localhost:443")
  );

  yield* Console.log(
    `tcp ${overTcp}\nunix ${overUnix}\nloopback name ${loopbackName}`
  );
});

await Effect.runPromise(
  program.pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer))
);
