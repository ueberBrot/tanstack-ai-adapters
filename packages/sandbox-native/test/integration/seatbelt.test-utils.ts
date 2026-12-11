import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as NodePath from "@effect/platform-node-shared/NodePath";
import * as NodeSocketServer from "@effect/platform-node-shared/NodeSocketServer";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";

import { readHead, untilClosed } from "../../src/stream.ts";
import type { Pull } from "../../src/stream.ts";

/** What an upstream server saw. */
export type UpstreamEvent =
  | { readonly _tag: "Closed"; readonly path: string }
  | { readonly _tag: "Received"; readonly head: string; readonly path: string };

const drain = (pull: Pull): Effect.Effect<void, Socket.SocketError> =>
  pull.pipe(
    Effect.flatMap(
      Option.match({ onNone: () => Effect.void, onSome: () => drain(pull) })
    )
  );

const response = (body: string) =>
  [
    "HTTP/1.1 200 OK",
    "Content-Type: text/plain",
    `Content-Length: ${new TextEncoder().encode(body).length}`,
    "Connection: close",
    "",
    body,
  ].join("\r\n");

const serve =
  (body: string, events: Queue.Queue<UpstreamEvent>) =>
  (socket: Socket.Socket) =>
    Effect.scoped(
      Effect.gen(function* answer() {
        const pull = untilClosed(yield* Socket.readerBytes(socket));
        const received = yield* readHead(pull, 65_536);

        if (Option.isNone(received)) {
          return;
        }

        const { head } = received.value;
        const path = head.split(" ").at(1) ?? "/";

        yield* Queue.offer(events, { _tag: "Received", head, path });

        if (path.endsWith("/hold")) {
          yield* drain(pull);

          yield* Queue.offer(events, { _tag: "Closed", path });

          return;
        }

        yield* socket.writer.pipe(
          Effect.flatMap((writer) => writer.write(response(body))),
          Effect.scoped
        );
      })
    ).pipe(Effect.ignore);

/**
 * Starts an HTTP server that answers every request with `body`, except a
 * path ending in `/hold`, which it never answers.
 *
 * @param host - `127.0.0.1` or `::1`.
 * @param body - The response body.
 * @returns Its port, what it saw, and a function that stops it.
 */
export const startUpstream = async (host: string, body: string) => {
  const scope = Effect.runSync(Scope.make());

  const started = Effect.gen(function* listen() {
    const events = yield* Queue.unbounded<UpstreamEvent>();

    const server = yield* NodeSocketServer.make({
      allowHalfOpen: true,
      port: 0,
      host,
    });

    yield* Effect.forkScoped(server.run(serve(body, events)));

    const port =
      server.address._tag === "UnixPathAddress" ? 0 : server.address.port;

    return { events, port };
  });

  const { events, port } = await Effect.runPromise(
    started.pipe(Scope.provide(scope))
  );

  return {
    close: async () => {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    },
    next: async () => await Effect.runPromise(Queue.take(events)),
    seen: () => Effect.runSync(Queue.size(events)),
    port,
  };
};

const plainHttp = "http";

const hostLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);

/**
 * Runs a file or path operation of the test itself, outside any sandbox.
 *
 * @param effect - The operation.
 * @returns Its result.
 */
export const onHost = async <A, E>(
  effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>
) => await Effect.runPromise(effect.pipe(Effect.provide(hostLayer)));

/**
 * Tells whether a process still runs, by sending it signal 0.
 *
 * @param pid - The process ID.
 * @returns `true` while it runs.
 */
export const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
};

/**
 * Takes the median of a list of numbers.
 *
 * @param values - At least one number.
 * @returns The median.
 */
export const median = (values: readonly number[]) => {
  const sorted = values.toSorted((left, right) => left - right);
  const lower = sorted[Math.floor((sorted.length - 1) / 2)] ?? 0;
  const upper = sorted[Math.ceil((sorted.length - 1) / 2)] ?? 0;

  return (lower + upper) / 2;
};

/**
 * Builds a plain HTTP URL. The sandbox tests use plain HTTP on purpose: the
 * proxy forwards it itself, while HTTPS goes through a CONNECT tunnel.
 *
 * @param authority - The host and port.
 * @param path - The path, starting with `/`.
 * @returns The URL.
 */
export const plainHttpUrl = (authority: string, path = "/") =>
  `${plainHttp}://${authority}${path}`;

/**
 * Runs an async step a number of times, one after the other.
 *
 * @param times - How often.
 * @param step - The step, which gets the run number.
 * @returns What every run returned, in order.
 */
export const inSequence = async <A>(
  times: number,
  step: (run: number) => Promise<A>
): Promise<A[]> => {
  if (times <= 0) {
    return [];
  }

  const earlier = await inSequence(times - 1, step);

  return [...earlier, await step(times - 1)];
};
