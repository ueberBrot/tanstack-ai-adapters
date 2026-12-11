import * as NodeSocket from "@effect/platform-node-shared/NodeSocket";
import * as NodeSocketServer from "@effect/platform-node-shared/NodeSocketServer";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Socket from "effect/socket/Socket";

import { parseHostPattern } from "../../src/policy.ts";
import { copyAll, readHead, untilClosed } from "../../src/stream.ts";
import type { Pull } from "../../src/stream.ts";

export const policyOf = (...entries: string[]) => ({
  allow: entries.map((entry) => Result.getOrThrow(parseHostPattern(entry))),
});

const portOf = (address: NetAddress.SocketAddress) =>
  address._tag === "UnixPathAddress" ? 0 : address.port;

const connectOptions = (address: NetAddress.SocketAddress) =>
  address._tag === "UnixPathAddress"
    ? { allowHalfOpen: true, path: address.path }
    : {
        allowHalfOpen: true,
        host: NetAddress.formatIp(address.address),
        port: address.port,
      };

const readText = (pull: Pull) =>
  Effect.gen(function* readUntilClosed() {
    const decoder = new TextDecoder();
    let text = "";

    for (;;) {
      const chunks = yield* pull;

      if (Option.isNone(chunks)) {
        return text;
      }

      for (const chunk of chunks.value) {
        text += decoder.decode(chunk, { stream: true });
      }
    }
  });

const sendAndEnd = (socket: Socket.Socket, text: string) =>
  socket.writer.pipe(
    Effect.flatMap((writer) => writer.write(text)),
    Effect.scoped
  );

const listen = <E>(
  handle: (
    pull: Pull,
    writer: Socket.Writer,
    socket: Socket.Socket
  ) => Effect.Effect<void, E | Socket.SocketError>
) =>
  Effect.gen(function* listenOnLoopback() {
    const server = yield* NodeSocketServer.make({
      allowHalfOpen: true,
      host: "127.0.0.1",
      port: 0,
    });

    yield* Effect.forkScoped(
      server.run((socket) =>
        Effect.scoped(
          Effect.gen(function* serve() {
            const pull = untilClosed(yield* Socket.readerBytes(socket));
            const writer = yield* socket.writer;

            yield* handle(pull, writer, socket);
          })
        ).pipe(Effect.ignore)
      )
    );

    return portOf(server.address);
  });

export const echoServer = listen(copyAll);

export const greetingServer = (greeting: string) =>
  Effect.gen(function* startGreetingServer() {
    const received = yield* Deferred.make<string>();

    const port = yield* listen((pull, _writer, socket) =>
      sendAndEnd(socket, greeting).pipe(
        Effect.andThen(readText(pull)),
        Effect.flatMap((text) => Deferred.succeed(received, text))
      )
    );

    return { port, received: Deferred.await(received) };
  });

export const recordingServer = (
  response: string,
  answerAfter: (text: string) => boolean
) =>
  Effect.gen(function* startRecordingServer() {
    const received = yield* Deferred.make<string>();

    const port = yield* listen((pull, _writer, socket) =>
      Effect.gen(function* record() {
        const decoder = new TextDecoder();
        let text = "";

        while (!answerAfter(text)) {
          const chunks = yield* pull;

          if (Option.isNone(chunks)) {
            break;
          }

          for (const chunk of chunks.value) {
            text += decoder.decode(chunk, { stream: true });
          }
        }

        yield* sendAndEnd(socket, response);

        yield* Deferred.succeed(received, text + (yield* readText(pull)));
      })
    );

    return { port, received: Deferred.await(received) };
  });

export const httpServer = (response: string) =>
  Effect.gen(function* startHttpServer() {
    const requestHead = yield* Deferred.make<string>();

    const port = yield* listen((pull, writer) =>
      readHead(pull, 65_536).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.void,
            onSome: ({ head }) =>
              Deferred.succeed(requestHead, head).pipe(
                Effect.andThen(writer.write(response))
              ),
          })
        )
      )
    );

    return { port, requestHead: Deferred.await(requestHead) };
  });

export const closedPort = Effect.scoped(
  NodeSocketServer.make({ host: "127.0.0.1", port: 0 }).pipe(
    Effect.map((server) => portOf(server.address))
  )
);

export const openClient = (address: NetAddress.SocketAddress) =>
  Effect.gen(function* connectClient() {
    const socket = yield* NodeSocket.makeNet(connectOptions(address));
    const pull = untilClosed(yield* Socket.readerBytes(socket));
    const writer = yield* socket.writer;
    const decoder = new TextDecoder();
    let received = "";

    const readUntil = (done: (text: string) => boolean) =>
      Effect.gen(function* readMore() {
        while (!done(received)) {
          const chunks = yield* pull;

          if (Option.isNone(chunks)) {
            break;
          }

          for (const chunk of chunks.value) {
            received += decoder.decode(chunk, { stream: true });
          }
        }

        return received;
      });

    return {
      readAll: readUntil(() => false),
      readHead: readUntil((text) => text.includes("\r\n\r\n")),
      send: (text: string) => writer.write(text),
      sendAndEnd: (text: string) => sendAndEnd(socket, text),
      readUntil,
    };
  });

export const exchange = (address: NetAddress.SocketAddress, request: string) =>
  Effect.scoped(
    Effect.gen(function* sendOneRequest() {
      const client = yield* openClient(address);

      yield* client.send(request);

      return yield* client.readAll;
    })
  );

export const requestStatus = (
  address: NetAddress.SocketAddress,
  request: string
) =>
  Effect.scoped(
    Effect.gen(function* sendAndReadStatus() {
      const client = yield* openClient(address);

      yield* client.send(request);

      const head = yield* client.readHead;

      return Number(head.split(" ")[1]);
    })
  );

export const connectRequest = (authority: string) =>
  `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`;
