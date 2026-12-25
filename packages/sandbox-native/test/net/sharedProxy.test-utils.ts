import * as NodeSocket from "@effect/platform-node-shared/NodeSocket";
import * as NodeSocketServer from "@effect/platform-node-shared/NodeSocketServer";
import * as Arr from "effect/Array";
import * as Bytes from "effect/Bytes";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Pull from "effect/Pull";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Socket from "effect/socket/Socket";
import type * as SocketServer from "effect/socket/SocketServer";
import * as Stream from "effect/Stream";

import { copyAll, untilClosed } from "../../src/net/http/stream.ts";
import type { BytePull } from "../../src/net/http/stream.ts";
import { listenOnLoopback } from "../../src/net/listener.ts";
import type { Listener } from "../../src/net/listener.ts";
import { parseHostPattern } from "../../src/net/policy/policy.ts";
import { SharedProxy } from "../../src/net/sharedProxy.ts";
import type { SharedProxyOptions } from "../../src/net/sharedProxy.ts";

export const proxyOf = (options: SharedProxyOptions) =>
  Layer.build(SharedProxy.layerWith(options)).pipe(
    Effect.map((services) => Context.get(services, SharedProxy))
  );

export const proxyInScope = proxyOf({});

export const policyOf = (...entries: string[]) => ({
  allow: entries.map((entry) => Result.getOrThrow(parseHostPattern(entry))),
});

const portOf = (address: NetAddress.SocketAddress) =>
  NetAddress.isUnixPathAddress(address) ? 0 : address.port;

const connectOptions = (address: NetAddress.SocketAddress) =>
  NetAddress.isUnixPathAddress(address)
    ? { allowHalfOpen: true, path: address.path }
    : {
        allowHalfOpen: true,
        host: NetAddress.formatIp(address.address),
        port: address.port,
      };

const textOf = (pull: BytePull) =>
  Stream.decodeText(Stream.fromPull(Effect.succeed(pull)));

const readText = (pull: BytePull) => Stream.mkString(textOf(pull));

const sendAndEnd = (socket: Socket.Socket, text: string) =>
  socket.writer.pipe(
    Effect.flatMap((writer) => writer.write(text)),
    Effect.scoped
  );

const listen = <E>(
  handle: (
    pull: BytePull,
    writer: Socket.Writer,
    socket: Socket.Socket
  ) => Effect.Effect<void, E | Socket.SocketError>
) =>
  Effect.gen(function* listenAndServe() {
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

export const lateReader = Effect.gen(function* startLateReader() {
  const reads = yield* Deferred.make<boolean>();
  const received = yield* Deferred.make<string>();

  const port = yield* listen((pull, _writer, socket) =>
    sendAndEnd(socket, "").pipe(
      Effect.andThen(Deferred.await(reads)),
      Effect.andThen(readText(pull)),
      Effect.flatMap((text) => Deferred.succeed(received, text))
    )
  );

  return {
    readAll: Deferred.succeed(reads, true).pipe(
      Effect.andThen(Deferred.await(received))
    ),
    port,
  };
});

const { subscribe, unsubscribe } = process.getBuiltinModule(
  "node:diagnostics_channel"
);

const { Socket: NetSocket } = process.getBuiltinModule("node:net");

const socketOpened = "net.client.socket";

export const watchSocketTo = Effect.fnUntraced(function* watchSocketTo(
  port: number
) {
  const sockets: NodeSocket.NetSocket["Service"][] = [];

  const note: Parameters<typeof subscribe>[1] = (message) => {
    if (
      Predicate.hasProperty(message, "socket") &&
      message.socket instanceof NetSocket
    ) {
      sockets.push(message.socket);
    }
  };

  yield* Effect.acquireRelease(
    Effect.sync(() => {
      subscribe(socketOpened, note);
    }),
    () => Effect.sync(() => unsubscribe(socketOpened, note))
  );

  const upstream = Effect.sync(() =>
    sockets.find(({ remotePort }) => remotePort === port)
  );

  const staysWaiting = upstream.pipe(
    Effect.map((socket) => (socket?.writableLength ?? 0) > 0),
    Effect.repeat({
      schedule: Schedule.spaced("1 millis"),
      times: 50,
      while: (waiting) => waiting,
    })
  );

  const got = (size: number) =>
    upstream.pipe(
      Effect.repeat({
        schedule: Schedule.spaced("1 millis"),
        until: (socket) => (socket?.bytesWritten ?? 0) >= size,
      })
    );

  return {
    fill: Effect.fnUntraced(function* fillPieceByPiece(
      send: (text: string) => Effect.Effect<void, Socket.SocketError>
    ) {
      let size = 0;

      while (!(yield* staysWaiting)) {
        size += 16_384;

        yield* send("x".repeat(16_384));

        yield* got(size);
      }
    }),
  };
});

export const twoPieceServer = (first: string, second: string) =>
  listen((pull, writer) =>
    writer
      .write(first)
      .pipe(
        Effect.andThen(readText(pull)),
        Effect.andThen(writer.write(second))
      )
  );

export const stalledServer = Effect.gen(function* startStalledServer() {
  const closed = yield* Deferred.make<boolean>();

  const port = yield* listen(() =>
    Effect.serviceOption(NodeSocket.NetSocket).pipe(
      Effect.flatMap(Effect.fromOption),
      Effect.flatMap((connection) =>
        Effect.sync(() => connection.destroyed || !connection.write("x")).pipe(
          Effect.repeat({
            schedule: Schedule.spaced("1 millis"),
            until: (done) => done,
          })
        )
      ),
      Effect.andThen(Deferred.succeed(closed, true))
    )
  );

  return { closed: Deferred.await(closed), port };
});

export const unreadServer = (text: string) =>
  Effect.gen(function* startUnreadServer() {
    const answer = yield* Deferred.make<boolean>();

    const port = yield* listen((_pull, _writer, socket) =>
      Deferred.await(answer).pipe(
        Effect.andThen(sendAndEnd(socket, text)),
        Effect.andThen(Effect.never)
      )
    );

    return { answer: Deferred.succeed(answer, true), port };
  });

export const resettingServer = listen((pull) =>
  pull.pipe(
    Effect.andThen(Effect.serviceOption(NodeSocket.NetSocket)),
    Effect.flatMap(Effect.fromOption),
    Effect.flatMap((connection) =>
      Effect.sync(() => {
        connection.resetAndDestroy();
      })
    )
  )
);

export const runFirst = (
  server: SocketServer.SocketServer["Service"],
  first: Effect.Effect<unknown>
) => ({
  ...server,
  run: <R, E, A>(handler: (socket: Socket.Socket) => Effect.Effect<A, E, R>) =>
    server.run((socket) => Effect.andThen(first, handler(socket))),
});

export const watchConnections = () => {
  const connections: NodeSocket.NetSocket["Service"][] = [];

  const note = Effect.serviceOption(NodeSocket.NetSocket).pipe(
    Effect.map((connection) => connections.push(...Option.toArray(connection)))
  );

  const unread = Effect.sync(() =>
    connections.filter(({ writableLength }) => writableLength > 0)
  );

  const staysUnread = unread.pipe(
    Effect.repeat({
      schedule: Schedule.spaced("1 millis"),
      times: 50,
      while: Arr.isReadonlyArrayNonEmpty,
    })
  );

  return {
    allClosed: Effect.sync(
      () => connections.length > 1 && connections.every(({ closed }) => closed)
    ).pipe(
      Effect.repeat({
        schedule: Schedule.spaced("1 millis"),
        until: (closed) => closed,
      })
    ),
    endedUnread: unread.pipe(
      Effect.repeat({
        schedule: Schedule.spaced("1 millis"),
        until: Arr.some(({ writableEnded }) => writableEnded),
      }),
      Effect.asVoid
    ),
    fill: (send: (text: string) => Effect.Effect<void, Socket.SocketError>) =>
      send("x".repeat(4096)).pipe(
        Effect.andThen(staysUnread),
        Effect.repeat({
          schedule: Schedule.spaced("1 millis"),
          until: Arr.isReadonlyArrayNonEmpty,
        }),
        Effect.asVoid
      ),
    listen: (listener: Listener) =>
      listenOnLoopback(listener).pipe(
        Effect.map((server) => runFirst(server, note))
      ),
  };
};

export type Watched = ReturnType<typeof watchConnections>;

export const endlessServer = (watched: Watched) =>
  listen((pull, writer) =>
    pull.pipe(
      Effect.andThen(writer.write("HTTP/1.1 200 OK\r\n\r\n")),
      Effect.andThen(watched.fill(writer.write))
    )
  );

export const unreadAnswer = (watched: Watched) =>
  Effect.gen(function* startUnreadAnswer() {
    const isUnread = yield* Deferred.make<boolean>();

    const port = yield* listen((pull, writer, socket) =>
      pull.pipe(
        Effect.andThen(writer.write("HTTP/1.1 200 OK\r\n\r\n")),
        Effect.andThen(watched.fill(writer.write)),
        Effect.andThen(Deferred.succeed(isUnread, true)),
        Effect.andThen(sendAndEnd(socket, `${"x".repeat(1_000_000)}the end`))
      )
    );

    return { isUnread: Deferred.await(isUnread), port };
  });

export const recordingServer = (response: string) =>
  Effect.gen(function* startRecordingServer() {
    const received = yield* Deferred.make<string>();
    const answer = yield* Deferred.make<boolean>();
    const text = yield* Ref.make("");

    const append = (more: string) =>
      Ref.update(text, (before) => before + more);

    const port = yield* listen((pull, _writer, socket) =>
      Effect.gen(function* record() {
        yield* Effect.forkScoped(
          Deferred.await(answer).pipe(
            Effect.andThen(sendAndEnd(socket, response))
          )
        );

        yield* Stream.runForEach(textOf(pull), append);

        yield* Deferred.succeed(received, yield* Ref.get(text));
      }).pipe(Effect.scoped)
    );

    return {
      answer: Deferred.succeed(answer, true),
      arrived: (length: number) =>
        Ref.get(text).pipe(
          Effect.repeat({
            schedule: Schedule.spaced("1 millis"),
            until: (arrived) => arrived.length >= length,
          })
        ),
      received: Deferred.await(received),
      port,
    };
  });

export const sendSlowly = (
  send: (piece: string) => Effect.Effect<void, Socket.SocketError>,
  pieces: readonly string[],
  pause: Duration.Input
) =>
  Effect.forEach(pieces, (piece) => send(piece).pipe(Effect.delay(pause)), {
    discard: true,
  });

export const lateServer = (pieces: readonly string[], pause: Duration.Input) =>
  listen((pull, writer) =>
    readText(pull).pipe(Effect.andThen(sendSlowly(writer.write, pieces, pause)))
  );

export const slowServer = (pieces: readonly string[], pause: Duration.Input) =>
  Effect.gen(function* startSlowServer() {
    const ended = yield* Deferred.make<boolean>();

    const port = yield* listen((pull, writer) =>
      sendSlowly(writer.write, pieces, pause).pipe(
        Effect.andThen(Effect.never),
        Effect.raceFirst(readText(pull)),
        Effect.andThen(Deferred.succeed(ended, true))
      )
    );

    return { ended: Deferred.await(ended), port };
  });

export const unreadSlowServer = (
  pieces: readonly string[],
  pause: Duration.Input
) =>
  listen((_pull, writer) =>
    sendSlowly(writer.write, pieces, pause).pipe(Effect.andThen(Effect.never))
  );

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
    const received = yield* Ref.make("");

    const readMore = pull.pipe(
      Effect.map((chunks) =>
        decoder.decode(Bytes.concat(chunks), { stream: true })
      ),
      Effect.flatMap((more) =>
        Ref.updateAndGet(received, (before) => before + more)
      )
    );

    const readUntil = (done: (text: string) => boolean) =>
      Ref.get(received).pipe(
        Effect.flatMap((text) =>
          done(text)
            ? Effect.succeed(text)
            : Effect.repeat(readMore, { until: done })
        ),
        Pull.catchDone(() => Ref.get(received))
      );

    return {
      readAll: readUntil(() => false),
      readHead: readUntil((text) => text.includes("\r\n\r\n")),
      send: (text: string) => writer.write(text),
      sendAndEnd: (text: string) => sendAndEnd(socket, text),
      readUntil,
    };
  });

export const sendUntilStuck = (
  client: Effect.Success<ReturnType<typeof openClient>>
) =>
  client
    .send("a".repeat(8_000_000))
    .pipe(
      Effect.timeoutOption("300 millis"),
      Effect.repeat({ until: Option.isNone })
    );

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
