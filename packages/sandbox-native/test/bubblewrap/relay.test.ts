import * as NodeSocket from "@effect/platform-node-shared/NodeSocket";
import * as NodeSocketServer from "@effect/platform-node-shared/NodeSocketServer";
import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import { uuidV4Unsafe } from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";

import programs from "../../programs.json" with { type: "json" };
import { readHead, untilClosed } from "../../src/net/http/stream.ts";
import { closedPort } from "../net/sharedProxy.test-utils.ts";
import { runtimes } from "../runtimes.test-utils.ts";
import { hostWithCommands } from "../sandbox.test-utils.ts";

const messageEnd = "\r\n\r\n";

const piece = new Uint8Array(4096);

const endOf = Effect.fnUntraced(function* endOf(socket: Socket.Socket) {
  const pull = untilClosed(yield* Socket.readerBytes(socket));

  const end = Effect.scoped(socket.writer);

  return {
    fill: Effect.gen(function* fill() {
      const writer = yield* socket.writer;
      const sent = yield* Ref.make(0);

      yield* writer
        .write(piece)
        .pipe(
          Effect.andThen(Ref.update(sent, (pieces) => pieces + 1)),
          Effect.forever,
          Effect.forkScoped
        );

      return yield* Ref.get(sent).pipe(
        Effect.flatMap((before) =>
          Ref.get(sent).pipe(
            Effect.delay("200 millis"),
            Effect.map((pieces) => ({ isFull: pieces === before, pieces }))
          )
        ),
        Effect.repeat({ until: ({ isFull }) => isFull }),
        Effect.map(({ pieces }) => pieces)
      );
    }).pipe(Effect.scoped),
    message: readHead(pull, 1024).pipe(
      Effect.map(Option.match({ onNone: () => "", onSome: ({ head }) => head }))
    ),
    read: Stream.fromPull(Effect.succeed(pull)).pipe(
      Stream.runFold(
        () => 0,
        (size, bytes) => size + bytes.length
      )
    ),
    say: (text: string) =>
      socket.writer.pipe(Effect.flatMap((writer) => writer.write(text))),
    sendAndEnd: (pieces: number) =>
      socket.writer.pipe(
        Effect.flatMap((writer) =>
          Effect.replicateEffect(writer.write(piece), pieces, { discard: true })
        ),
        Effect.scoped
      ),
    end,
  };
});

type End = Effect.Success<ReturnType<typeof endOf>>;

const accept = Effect.fnUntraced(function* accept(
  options: Parameters<typeof NodeSocketServer.make>[0]
) {
  const accepted = yield* Queue.unbounded<End>();

  const { address, run } = yield* NodeSocketServer.make({
    ...options,
    allowHalfOpen: true,
  });

  yield* Effect.forkScoped(
    run((socket) =>
      endOf(socket).pipe(
        Effect.flatMap((end) => Queue.offer(accepted, end)),
        Effect.andThen(Effect.never),
        Effect.scoped
      )
    )
  );

  return {
    next: Queue.take(accepted),
    port: NetAddress.isUnixPathAddress(address) ? 0 : address.port,
  };
});

const connectTo = (port: number) =>
  NodeSocket.makeNet({ allowHalfOpen: true, host: "127.0.0.1", port }).pipe(
    Effect.flatMap(endOf)
  );

const startRelay = Effect.fnUntraced(function* startRelay(runtime: string) {
  const fs = yield* FileSystem.FileSystem;
  const folder = yield* fs.makeTempDirectoryScoped();
  const paths = { ports: `${folder}/ports`, proxy: `${folder}/proxy` };
  const proxy = yield* accept({ path: paths.proxy });
  const ports = yield* accept({ path: paths.ports });
  const server = yield* accept({ host: "127.0.0.1", port: 0 });
  const port = yield* closedPort;
  const bridge = yield* closedPort;

  const { stdout } = yield* ChildProcess.make(
    runtime,
    [
      "-e",
      programs.relay,
      paths.proxy,
      String(port),
      paths.ports,
      String(bridge),
    ],
    { killSignal: "SIGKILL", stderr: "inherit" }
  );

  const control = yield* ports.next;

  yield* control.message;

  yield* control.say(`ready${messageEnd}`);

  yield* stdout.pipe(Stream.take(1), Stream.runDrain);

  return {
    "a published port": Effect.gen(function* openPort() {
      yield* control.say(`open ${uuidV4Unsafe()} ${server.port}${messageEnd}`);

      const host = yield* ports.next;

      yield* host.message;

      return { command: yield* server.next, host };
    }),
    "a tool bridge": Effect.gen(function* openBridge() {
      const command = yield* connectTo(bridge);
      const host = yield* proxy.next;

      yield* host.message;

      return { command, host };
    }),
    "the proxy": Effect.gen(function* openProxy() {
      const command = yield* connectTo(port);

      return { host: yield* proxy.next, command };
    }),
  };
}, Effect.provide(hostWithCommands));

const paths = ["a published port", "the proxy"] as const;

const directions = [
  { from: "command", to: "host" },
  { from: "host", to: "command" },
] as const;

const cases = paths.flatMap((path) =>
  directions.map((direction) => ({ ...direction, path }))
);

describe.each(runtimes)("the relay of a command on $name", ({ command }) => {
  it.live.each(cases)(
    "carries every byte from the $from to a $to that ended its side and reads late, through $path",
    Effect.fnUntraced(function* carriesEveryByte({ from, path, to }) {
      const relay = yield* startRelay(command);

      const open = relay[path].pipe(Effect.tap((ends) => ends[to].end));

      const full = yield* open.pipe(Effect.flatMap((ends) => ends[from].fill));

      const sizes = Arr.makeBy(20, (step) => Math.max(1, full - 8 * step));

      const transfer = ({
        ends,
        pieces,
      }: {
        readonly ends: Effect.Success<typeof open>;
        readonly pieces: number;
      }) =>
        Effect.all(
          [
            ends[from].sendAndEnd(pieces),
            ends[to].read.pipe(Effect.delay("500 millis")),
          ],
          { concurrency: 2 }
        ).pipe(Effect.map(([, size]) => size / piece.length));

      const transfers = yield* Effect.all(
        sizes.map((pieces) =>
          open.pipe(Effect.map((ends) => ({ ends, pieces })))
        )
      );

      const received = yield* Effect.all(transfers.map(transfer), {
        concurrency: "unbounded",
      });

      expect(received).toStrictEqual(sizes);
    })
  );

  it.live.each([
    { answer: `HTTP/1.1 403 Forbidden${messageEnd}no`, name: "refuses it" },
    { answer: "HTTP/1.1 200 Conn", name: "ends within its answer" },
    { answer: "", name: "ends without an answer" },
  ])(
    "closes both sides of a tunnel to a tool bridge when the proxy $name",
    Effect.fnUntraced(function* closesBothSides({ answer }) {
      const relay = yield* startRelay(command);
      const { command: caller, host } = yield* relay["a tool bridge"];

      yield* Effect.scoped(host.say(answer));

      const closed = yield* Effect.all({
        command: Effect.timeoutOption(caller.read, "2 seconds"),
        host: Effect.timeoutOption(host.read, "2 seconds"),
      });

      expect(closed).toStrictEqual({
        command: Option.some(0),
        host: Option.some(0),
      });
    })
  );
});
