import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as NetAddress from "effect/net/NetAddress";
import * as Scope from "effect/Scope";

import { Listeners } from "../../src/net/listener.ts";
import type { Listen } from "../../src/net/listener.ts";
import { publishThroughRelays } from "../../src/net/ports.ts";
import { openClient } from "./sharedProxy.test-utils.ts";

export const messageEnd = "\r\n\r\n";

export const published = 3000;

export const at = (port: number) =>
  NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", port);

export const openPorts = Effect.fnUntraced(function* openPorts(listen: Listen) {
  const fs = yield* FileSystem.FileSystem;
  const path = `${yield* fs.makeTempDirectoryScoped()}/socket`;

  const { hostPortOf } = yield* publishThroughRelays(
    Listeners.Unix({ path }),
    listen
  );

  return {
    connect: hostPortOf(published).pipe(
      Effect.flatMap((port) => openClient(at(port)))
    ),
    socket: NetAddress.unixPathAddress(path),
    hostPortOf,
  };
}, Effect.provide(NodeFileSystem.layer));

export type Ports = Effect.Success<ReturnType<typeof openPorts>>;

export const startRelay = Effect.fnUntraced(function* registerRelay({
  socket,
}: Pick<Ports, "socket">) {
  const scope = yield* Scope.make();

  yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));

  const control = yield* openClient(socket).pipe(Scope.provide(scope));

  yield* control.send(`relay${messageEnd}`);

  yield* control.readHead;

  let questions = 0;

  return {
    control,
    leave: Scope.close(scope, Exit.void),
    question: Effect.gen(function* readQuestion() {
      questions += 1;

      const asked = questions + 1;

      const text = yield* control.readUntil(
        (received) => received.split(messageEnd).length > asked
      );

      const [word, id = "", port] = (
        text.split(messageEnd)[questions] ?? ""
      ).split(" ");

      return { text: `${word} ${port}`, id };
    }),
  };
});

export const joinAs = (
  { socket }: Pick<Ports, "socket">,
  id: string,
  text = ""
) =>
  openClient(socket).pipe(
    Effect.tap((server) => server.send(`join ${id}${messageEnd}${text}`))
  );
