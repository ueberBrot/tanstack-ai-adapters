import * as NodeSocket from "@effect/platform-node-shared/NodeSocket";
import * as NodeSocketServer from "@effect/platform-node-shared/NodeSocketServer";
import * as Bytes from "effect/Bytes";
import * as Effect from "effect/Effect";
import type * as Host from "effect/net/Host";
import type * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Pull from "effect/Pull";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";

import { Authority } from "../../src/net/authority.ts";
import { readHead } from "../../src/net/stream.ts";
import type { BytePull } from "../../src/net/stream.ts";
import { openReader } from "../../src/net/upstream.ts";
import { connectRequest } from "./sharedProxy.test-utils.ts";

const answerTo = (head: string) => {
  const path = head.split(" ")[1] ?? "";

  return `HTTP/1.1 200 OK\r\nContent-Length: ${path.length}\r\nConnection: close\r\n\r\n${path}`;
};

const decoder = new TextDecoder();

const bodyLength = (head: string) => {
  const { length = "0" } =
    /^content-length: (?<length>\d+)$/imu.exec(head)?.groups ?? {};

  return Number(length);
};

const readBody = (pull: BytePull, length: number, first: Uint8Array) =>
  Effect.gen(function* readUntilComplete() {
    let body = first;

    while (body.length < length) {
      body = Bytes.concat([body, ...(yield* pull)]);
    }

    return decoder.decode(body);
  });

export const tlsServer = (certifiedFor: Host.DomainName) =>
  Effect.gen(function* startTlsServer() {
    const authority = yield* Authority;
    const identity = yield* authority.identityOf(certifiedFor);
    const requests = yield* Queue.unbounded<string>();

    const server = yield* NodeSocketServer.make({ host: "127.0.0.1", port: 0 });

    yield* Effect.forkScoped(
      server.run((socket) =>
        Effect.scoped(
          Effect.gen(function* answerOnce() {
            const { pull, upgrade } = yield* openReader(socket);
            const writer = yield* socket.writer;

            yield* upgrade(identity);

            const { head, rest } = yield* readHead(pull, 65_536).pipe(
              Effect.flatMap(Effect.fromOption)
            );

            const body = yield* readBody(pull, bodyLength(head), rest);

            yield* Queue.offer(requests, `${head}\r\n\r\n${body}`);

            yield* writer.write(answerTo(head));
          })
        ).pipe(Effect.ignore)
      )
    );

    return {
      certificate: yield* authority.certificate,
      port: server.address._tag === "UnixPathAddress" ? 0 : server.address.port,
      received: Queue.clear(requests),
    };
  });

export const openTunnel = Effect.fnUntraced(function* connectThrough(
  proxy: NetAddress.SocketAddress,
  authority: string,
  early = ""
) {
  const socket = yield* NodeSocket.makeNet({
    host: "127.0.0.1",
    port: proxy._tag === "UnixPathAddress" ? 0 : proxy.port,
  });

  const { pull, upgrade } = yield* openReader(socket);
  const writer = yield* socket.writer;
  const received = yield* Ref.make("");

  yield* writer.write(`${connectRequest(authority)}${early}`);

  const established = yield* readHead(pull, 65_536);

  const readAll = pull.pipe(
    Effect.flatMap((chunks) =>
      Ref.update(
        received,
        (before) => before + decoder.decode(Bytes.concat(chunks))
      )
    ),
    Effect.forever,
    Pull.catchDone(() => Ref.get(received))
  );

  return {
    status: Option.match(established, {
      onNone: () => 0,
      onSome: ({ head }) => Number(head.split(" ")[1]),
    }),
    readAll,
    upgrade,
    writer,
  };
});

export const httpsRequest = Effect.fnUntraced(function* requestThrough(
  proxy: NetAddress.SocketAddress,
  {
    ca,
    host,
    port,
    request,
  }: {
    readonly ca: string;
    readonly host: string;
    readonly port: number;
    readonly request: string;
  }
) {
  const { readAll, upgrade, writer } = yield* openTunnel(
    proxy,
    `${host}:${port}`
  );

  yield* upgrade({ ca, servername: host });

  yield* writer.write(request);

  return yield* readAll;
}, Effect.scoped);
