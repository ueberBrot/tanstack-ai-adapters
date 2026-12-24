import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Scope from "effect/Scope";

import { Listeners } from "../../src/net/listener.ts";
import type { Listener } from "../../src/net/listener.ts";
import { joinAs, openPorts, startRelay } from "../net/ports.test-utils.ts";
import {
  connectRequest,
  echoServer,
  endlessServer,
  openClient,
  policyOf,
  proxyInScope,
  proxyOf,
  requestStatus,
  watchConnections,
} from "../net/sharedProxy.test-utils.ts";

const tunnelThrough = (listener: Listener) =>
  Effect.gen(function* tunnelPing() {
    const echo = yield* echoServer;
    const proxy = yield* proxyInScope;
    const channel = yield* proxy.attach(policyOf("127.0.0.1"), listener);
    const client = yield* openClient(channel.address);

    yield* client.send(connectRequest(`127.0.0.1:${echo}`));

    const head = yield* client.readHead;

    yield* client.send("ping");

    const received = yield* client.readUntil((text) => text.endsWith("ping"));

    return received.slice(head.length);
  });

const closeUnreadProxy = Effect.gen(function* closeUnreadProxy() {
  const sandbox = yield* Scope.make();
  const watched = watchConnections();
  const server = yield* endlessServer(watched);

  const proxy = yield* proxyOf({ listen: watched.listen }).pipe(
    Scope.provide(sandbox)
  );

  const { address } = yield* proxy
    .attach(policyOf("127.0.0.1"), Listeners.Tcp())
    .pipe(Scope.provide(sandbox));

  const client = yield* openClient(address);

  const connect = connectRequest(`127.0.0.1:${server}`);

  yield* client.sendAndEnd(`${connect}go`);

  yield* watched.endedUnread;

  yield* Scope.close(sandbox, Exit.void);
});

const closeUnreadPort = Effect.gen(function* closeUnreadPort() {
  const sandbox = yield* Scope.make();
  const watched = watchConnections();
  const ports = yield* openPorts(watched.listen).pipe(Scope.provide(sandbox));
  const relay = yield* startRelay(ports);
  const client = yield* ports.connect;

  yield* client.sendAndEnd("question");

  const { id } = yield* relay.question;
  const server = yield* joinAs(ports, id);

  yield* watched.fill(server.send);

  yield* server.sendAndEnd("");

  yield* watched.endedUnread;

  yield* Scope.close(sandbox, Exit.void);
});

const program = Effect.gen(function* runInHost() {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped();
  const proxy = yield* proxyInScope;
  const channel = yield* proxy.attach(policyOf("localhost"), Listeners.Tcp());

  const socketPath = `${directory}/proxy.sock`;
  const overTcp = yield* tunnelThrough(Listeners.Tcp());
  const overUnix = yield* tunnelThrough(Listeners.Unix({ path: socketPath }));

  const loopbackName = yield* requestStatus(
    channel.address,
    connectRequest("localhost:443")
  );

  yield* closeUnreadProxy;

  yield* closeUnreadPort;

  yield* Console.log(
    `tcp ${overTcp}\nunix ${overUnix}\nloopback name ${loopbackName}\nclosed`
  );
});

await Effect.runPromise(
  program.pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer))
);
