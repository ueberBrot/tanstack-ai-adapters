import * as Arr from "effect/Array";
import { uuidV4Unsafe } from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as MutableHashMap from "effect/MutableHashMap";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as ScopedCache from "effect/ScopedCache";
import * as Semaphore from "effect/Semaphore";
import * as Socket from "effect/socket/Socket";
import type { SocketServerError } from "effect/socket/SocketServer";

import { relay as copy } from "./http/relay.ts";
import { readHead, untilClosed } from "./http/stream.ts";
import type { BytePull } from "./http/stream.ts";
import { writerClosedWhen } from "./http/writer.ts";
import { letProcessExit } from "./letProcessExit.ts";
import { limitConnections } from "./limitConnections.ts";
import {
  connectionClosed,
  holdPort,
  Listeners,
  listenOnLoopback,
} from "./listener.ts";
import type { Listen, Listener } from "./listener.ts";

const answerTimeout = "5 seconds";

const searchTimeout = "15 seconds";

const firstMessageTimeout = "10 seconds";

const maxMessageBytes = 128;

const mostRelays = 256;

const mostUnread = 512;

const messageEnd = "\r\n\r\n";

const keepsProcessAlive =
  "The published ports keep your process alive until you destroy the sandbox";

const nothing = new Uint8Array();

interface Connection {
  readonly pull: BytePull;
  readonly socket: Socket.Socket;
}

interface Client extends Connection {
  readonly finished: Deferred.Deferred<boolean, Socket.SocketError>;
}

type Relay = Pick<Socket.Writer, "write">;

interface Request {
  readonly client: Client;
  readonly relay: Relay;
  readonly settled: Deferred.Deferred<boolean>;
}

interface Commands {
  readonly relays: Ref.Ref<readonly Relay[]>;
  readonly unread: Semaphore.Semaphore;
  readonly waiting: MutableHashMap.MutableHashMap<string, Request>;
}

const take = ({ waiting }: Commands, id: string) =>
  Effect.sync(() => {
    const request = MutableHashMap.get(waiting, id);

    MutableHashMap.remove(waiting, id);

    return request;
  });

const joins = (
  commands: Commands,
  relay: Relay,
  port: number,
  client: Client
) =>
  Effect.gen(function* askRelay() {
    const id = uuidV4Unsafe();
    const settled = yield* Deferred.make<boolean>();

    return yield* Effect.sync(() => {
      MutableHashMap.set(commands.waiting, id, { client, relay, settled });
    }).pipe(
      Effect.andThen(relay.write(`open ${id} ${port}${messageEnd}`)),
      Effect.andThen(Deferred.await(settled)),
      Effect.timeoutOption(answerTimeout),
      Effect.ignore,
      Effect.andThen(take(commands, id)),
      Effect.ensuring(take(commands, id)),
      Effect.map(Option.isNone)
    );
  });

const serveClient = (commands: Commands, port: number) =>
  Effect.fnUntraced(
    function* serve(socket: Socket.Socket) {
      const client: Client = {
        finished: yield* Deferred.make<boolean, Socket.SocketError>(),
        pull: untilClosed(yield* Socket.readerBytes(socket)),
        socket,
      };

      yield* writerClosedWhen(socket, Exit.isFailure);

      const joined = yield* Ref.get(commands.relays).pipe(
        Effect.flatMap(
          Effect.findFirst((relay) => joins(commands, relay, port, client))
        ),
        Effect.raceFirst(Effect.as(connectionClosed, Option.none())),
        Effect.timeoutOption(searchTimeout),
        Effect.map(Option.flatten)
      );

      if (Option.isSome(joined)) {
        yield* Deferred.await(client.finished);
      }
    },
    Effect.scoped,
    Effect.catchTag("SocketError", () => Effect.void)
  );

const joinCommand = (
  commands: Commands,
  id: string,
  { pull, socket }: Connection,
  rest: Uint8Array
) =>
  Effect.acquireUseRelease(
    take(commands, id),
    Option.match({
      onNone: () => Effect.succeed(false),
      onSome: ({ client, settled }) =>
        Deferred.succeed(settled, true).pipe(
          Effect.andThen(
            Effect.all(
              [
                copy(client.pull, socket, nothing),
                copy(pull, client.socket, rest),
              ],
              { concurrency: 2, discard: true }
            )
          ),
          Effect.as(true)
        ),
    }),
    (request, exit) =>
      Option.match(request, {
        onNone: () => Effect.void,
        onSome: ({ client }) => Deferred.done(client.finished, exit),
      })
  );

const settle = (
  { waiting }: Commands,
  matches: (request: Request, id: string) => boolean
) =>
  Effect.forEach(
    [...waiting].filter(([id, request]) => matches(request, id)),
    ([, { settled }]) => Deferred.succeed(settled, true),
    { discard: true }
  );

const refusal = "refused ";

const forget = (commands: Commands, relay: Relay) =>
  Ref.update(
    commands.relays,
    Arr.filter((other) => other !== relay)
  ).pipe(
    Effect.andThen(settle(commands, (request) => request.relay === relay))
  );

const serveRelay = Effect.fnUntraced(function* serve(
  commands: Commands,
  { pull, socket }: Connection,
  first: Uint8Array
) {
  const relay: Relay = yield* socket.writer;

  const isKept = yield* Effect.acquireRelease(
    Ref.modify(commands.relays, (relays) =>
      relays.length < mostRelays
        ? ([true, [relay, ...relays]] as const)
        : ([false, relays] as const)
    ),
    () => forget(commands, relay)
  );

  if (!isKept) {
    return;
  }

  yield* relay.write(`ready${messageEnd}`);

  let received = yield* readHead(pull, maxMessageBytes, first);

  while (Option.isSome(received) && received.value.head.startsWith(refusal)) {
    const { head, rest } = received.value;

    yield* settle(
      commands,
      (request, id) => request.relay === relay && head === refusal + id
    );

    received = yield* readHead(pull, maxMessageBytes, rest);
  }
});

const joining = "join ";

const serveCommand = (commands: Commands) =>
  Effect.fnUntraced(
    function* serve(socket: Socket.Socket) {
      const connection = {
        pull: untilClosed(yield* Socket.readerBytes(socket)),
        socket,
      };

      yield* writerClosedWhen(socket, Exit.isFailure);

      const received = yield* readHead(connection.pull, maxMessageBytes).pipe(
        Effect.timeoutOption(firstMessageTimeout),
        Effect.map(Option.flatten),
        Semaphore.withPermitsIfAvailable(commands.unread, 1),
        Effect.map(Option.flatten)
      );

      if (Option.isNone(received)) {
        return;
      }

      const { head, rest } = received.value;

      if (head === "relay") {
        yield* serveRelay(commands, connection, rest);
      } else if (head.startsWith(joining)) {
        yield* joinCommand(
          commands,
          head.slice(joining.length),
          connection,
          rest
        );
      }
    },
    Effect.scoped,
    Effect.catchTag(["Refusal", "SocketError"], () => Effect.void)
  );

const joinOrInterrupt = <A, E>(fiber: Fiber.Fiber<A, E>) =>
  Fiber.join(fiber).pipe(Effect.onInterrupt(() => Fiber.interrupt(fiber)));

export const publishThroughRelays = Effect.fnUntraced(function* publish(
  listener: Listener,
  listen: Listen = listenOnLoopback
) {
  const commands: Commands = {
    relays: yield* Ref.make<readonly Relay[]>([]),
    unread: yield* Semaphore.make(mostUnread),
    waiting: MutableHashMap.empty(),
  };

  const server = yield* listen(listener);

  yield* letProcessExit(server, keepsProcessAlive);

  yield* Effect.forkScoped(server.run(serveCommand(commands)));

  const listeners = yield* ScopedCache.makeWith({
    capacity: Number.POSITIVE_INFINITY,
    lookup: Effect.fnUntraced(function* listenFor(port: number) {
      const opened = yield* listen(Listeners.Tcp()).pipe(
        Effect.flatMap(limitConnections)
      );

      const { address } = opened;
      const hostPort = NetAddress.isUnixPathAddress(address) ? 0 : address.port;

      yield* holdPort(hostPort, yield* Effect.scope);

      yield* letProcessExit(opened, keepsProcessAlive);

      yield* Effect.forkScoped(opened.run(serveClient(commands, port)));

      return hostPort;
    }),
    timeToLive: (exit: Exit.Exit<number, SocketServerError>) =>
      Exit.isSuccess(exit) ? "Infinity" : 0,
  });

  const opening = yield* FiberSet.make<number, SocketServerError>();

  return {
    hostPortOf: (port: number) =>
      ScopedCache.get(listeners, port).pipe(
        FiberSet.run(opening),
        Effect.flatMap(joinOrInterrupt)
      ),
  };
});
