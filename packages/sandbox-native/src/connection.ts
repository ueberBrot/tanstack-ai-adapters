import * as NodeSocket from "@effect/platform-node-shared/NodeSocket";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Dns from "effect/net/Dns";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";

import { allowsAddress, allowsHost } from "./policy.ts";
import type { Policy } from "./policy.ts";
import { Refusal, refusalResponse } from "./refusal.ts";
import { formatAuthority, forwardHead, parseRequestHead } from "./request.ts";
import type { Destination } from "./request.ts";
import {
  concatBytes,
  copyAll,
  encodeLatin1,
  readHead,
  untilClosed,
} from "./stream.ts";
import type { Pull } from "./stream.ts";

/** Bounds on what one client connection may cost the proxy. */
export interface Limits {
  /** The time to connect to one address of the destination. */
  readonly connectTimeout: Duration.Input;
  /** The time a client has to send its whole request head. */
  readonly headTimeout: Duration.Input;
  /** The largest request head the proxy reads, in bytes. */
  readonly maxHeadBytes: number;
}

/** What every connection of one sandbox needs. */
export interface ConnectionContext {
  readonly dns: Dns.Dns["Service"];
  readonly limits: Limits;
  readonly policy: Policy;
}

const connectionEstablished = new TextEncoder().encode(
  "HTTP/1.1 200 Connection Established\r\n\r\n"
);

const relay = (pull: Pull, to: Socket.Socket, first: Uint8Array) =>
  Effect.scoped(
    Effect.gen(function* relayOneWay() {
      const writer = yield* to.writer;

      if (first.length > 0) {
        yield* writer.write(first);
      }

      yield* copyAll(pull, writer);
    })
  );

const describe = (destination: Destination) =>
  destination.host._tag === "Name"
    ? destination.host.name
    : NetAddress.formatIp(destination.host.address);

const resolve = Effect.fnUntraced(function* resolve(
  { dns, policy }: ConnectionContext,
  destination: Destination
) {
  const { host } = destination;

  if (!allowsHost(policy, host)) {
    return yield* new Refusal({
      reason: `Blocked by the sandbox network policy: ${describe(destination)} is not on the allow-list`,
      status: 403,
    });
  }

  if (host._tag === "Address") {
    return [host.address] as const;
  }

  const addresses = yield* dns.lookup(host.name).pipe(
    Effect.mapError(
      (dnsError) =>
        new Refusal({
          reason: `Cannot resolve ${host.name}: ${dnsError.reason}`,
          status: 502,
        })
    )
  );

  const refused = addresses.find((address) => !allowsAddress(policy, address));

  if (refused !== undefined) {
    return yield* new Refusal({
      reason: `Blocked by the sandbox network policy: ${host.name} resolves to ${NetAddress.formatIp(refused)}, which is not a public address`,
      status: 403,
    });
  }

  return addresses;
});

const connectTo = (
  address: NetAddress.IpAddress,
  port: number,
  timeout: Duration.Input
) =>
  Effect.gen(function* connectToAddress() {
    const attempt = yield* Scope.fork(yield* Effect.scope);

    return yield* Effect.gen(function* openSocket() {
      const socket = yield* NodeSocket.makeNet({
        allowHalfOpen: true,
        host: NetAddress.formatIp(address),
        openTimeout: timeout,
        port,
      });

      const pull = yield* Socket.readerBytes(socket);

      return { pull: untilClosed(pull), socket };
    }).pipe(
      Scope.provide(attempt),
      Effect.onError((cause) => Scope.close(attempt, Exit.failCause(cause)))
    );
  });

const connect = Effect.fnUntraced(function* connect(
  context: ConnectionContext,
  destination: Destination
) {
  const addresses = yield* resolve(context, destination);

  return yield* Effect.firstSuccessOf(
    addresses.map((address) =>
      connectTo(address, destination.port, context.limits.connectTimeout)
    )
  ).pipe(
    Effect.mapError(
      (socketError) =>
        new Refusal({
          reason: `Cannot connect to ${formatAuthority(destination)}: ${socketError.message}`,
          status: 502,
        })
    )
  );
});

const headTimeout = (limits: Limits) =>
  Effect.timeoutOrElse({
    duration: limits.headTimeout,
    orElse: () =>
      Effect.fail(
        new Refusal({
          reason: `The request head did not arrive within ${Duration.format(Duration.fromInputUnsafe(limits.headTimeout))}`,
          status: 408,
        })
      ),
  });

const handle = Effect.fnUntraced(function* handle(
  context: ConnectionContext,
  client: Socket.Socket,
  pull: Pull
) {
  const received = yield* readHead(pull, context.limits.maxHeadBytes).pipe(
    headTimeout(context.limits)
  );

  if (Option.isNone(received)) {
    return;
  }

  const { head, rest } = received.value;
  const request = yield* Effect.fromResult(parseRequestHead(head));
  const upstream = yield* connect(context, request.destination);
  const tunnel = request._tag === "Connect";

  yield* Effect.all(
    [
      relay(
        pull,
        upstream.socket,
        tunnel ? rest : concatBytes([encodeLatin1(forwardHead(request)), rest])
      ),
      relay(
        upstream.pull,
        client,
        tunnel ? connectionEstablished : new Uint8Array()
      ),
    ],
    { concurrency: 2, discard: true }
  );
});

/**
 * Serves one client connection of a sandbox: reads the request head, applies
 * the sandbox's policy, and then tunnels or forwards the bytes until both
 * sides close. A refused request gets an HTTP error response. The proxy never
 * follows redirects; they go back to the client like any other response.
 *
 * @param context - The sandbox's policy, the resolver and the limits.
 * @returns A handler for `SocketServer.run`.
 */
export const serveConnection =
  (context: ConnectionContext) => (client: Socket.Socket) =>
    Effect.scoped(
      Effect.gen(function* serve() {
        const pull = yield* Socket.readerBytes(client);
        const writer = yield* client.writer;

        yield* Effect.addFinalizer((exit) =>
          Exit.hasInterrupts(exit)
            ? Effect.ignore(writer.write(new Socket.CloseEvent()))
            : Effect.void
        );

        yield* handle(context, client, untilClosed(pull)).pipe(
          Effect.catchTag("Refusal", (refusal) =>
            writer.write(refusalResponse(refusal))
          )
        );
      })
    ).pipe(Effect.catchTag("SocketError", () => Effect.void));
