import * as NodeSocket from "@effect/platform-node-shared/NodeSocket";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Dns from "effect/net/Dns";
import * as NetAddress from "effect/net/NetAddress";
import * as Predicate from "effect/Predicate";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";

import { isPublicAddress } from "./address.ts";
import { formatAuthority } from "./heads.ts";
import { allowsAddress, allowsBridge, allowsHost } from "./policy.ts";
import type { Policy } from "./policy.ts";
import { Refusal } from "./refusal.ts";
import type { Destination } from "./request.ts";
import { reservedPorts } from "./reservedPorts.ts";
import { untilClosed } from "./stream.ts";

export interface Limits {
  readonly connectTimeout: Duration.Input;
  readonly headTimeout: Duration.Input;
  readonly maxHeadBytes: number;
}

export interface ConnectionContext {
  readonly dns: Dns.Dns["Service"];
  readonly limits: Limits;
  readonly policy: Policy;
  readonly upstreamAuthority?: string | undefined;
}

export const openReader = Effect.fnUntraced(function* readBytes(
  socket: Socket.Socket
) {
  const reader = yield* socket.reader;

  const pull = yield* Socket.readerBytes(
    Socket.make({ reader: Effect.succeed(reader), writer: socket.writer })
  );

  return { pull: untilClosed(pull), upgrade: reader.upgrade };
});

const describe = (destination: Destination) =>
  destination.host._tag === "Name"
    ? destination.host.name
    : NetAddress.formatIp(destination.host.address);

const lookup = Effect.fnUntraced(function* lookup(
  { dns, policy }: ConnectionContext,
  name: string
) {
  const addresses = yield* dns.lookup(name).pipe(
    Effect.mapError(
      (dnsError) =>
        new Refusal({
          reason: `Cannot resolve ${name}: ${dnsError.reason}`,
          status: 502,
        })
    )
  );

  const refused = addresses.find((address) => !allowsAddress(policy, address));

  if (refused !== undefined) {
    return yield* new Refusal({
      reason: `Blocked by the sandbox network policy: ${name} resolves to ${NetAddress.formatIp(refused)}, which is not a public address`,
      status: 403,
    });
  }

  return addresses;
});

const resolve = Effect.fnUntraced(function* resolve(
  context: ConnectionContext,
  destination: Destination
) {
  const { host, port } = destination;

  if (host._tag === "Address" && allowsBridge(context.policy, destination)) {
    return [host.address] as const;
  }

  if (!allowsHost(context.policy, host)) {
    return yield* new Refusal({
      reason: `Blocked by the sandbox network policy: ${describe(destination)} is not on the allow-list`,
      status: 403,
    });
  }

  const addresses =
    host._tag === "Address"
      ? [host.address]
      : yield* lookup(context, host.name);

  if (
    reservedPorts.has(port) &&
    addresses.some((address) => !isPublicAddress(address))
  ) {
    return yield* new Refusal({
      reason: `Blocked by the sandbox network policy: ${formatAuthority(destination)} is a sandbox proxy channel or another sandbox's tool bridge`,
      status: 403,
    });
  }

  return addresses;
});

export const writerClosedOnInterrupt = (socket: Socket.Socket) =>
  Effect.tap(socket.writer, (writer) =>
    Effect.addFinalizer((exit) =>
      Exit.hasInterrupts(exit)
        ? Effect.ignore(writer.write(new Socket.CloseEvent()))
        : Effect.void
    )
  );

const connectTo = Effect.fnUntraced(function* connectToAddress(
  address: NetAddress.IpAddress,
  port: number,
  timeout: Duration.Input,
  tls?: Socket.TlsUpgradeOptions
) {
  const attempt = yield* Scope.fork(yield* Effect.scope);

  return yield* Effect.gen(function* openSocket() {
    const socket = yield* NodeSocket.makeNet({
      allowHalfOpen: true,
      host: NetAddress.formatIp(address),
      openTimeout: timeout,
      port,
    });

    const { pull, upgrade } = yield* openReader(socket);

    if (tls !== undefined) {
      yield* Effect.timeout(upgrade(tls), timeout);
    }

    yield* writerClosedOnInterrupt(socket);

    return { pull, socket };
  }).pipe(
    Scope.provide(attempt),
    Effect.onError((cause) => Scope.close(attempt, Exit.failCause(cause)))
  );
});

const messageOf = (error: Effect.Error<ReturnType<typeof connectTo>>) =>
  error._tag === "SocketError" &&
  error.reason._tag === "SocketUpgradeError" &&
  Predicate.isError(error.reason.cause)
    ? error.reason.cause.message
    : error.message;

export const connect = Effect.fnUntraced(function* connect(
  context: ConnectionContext,
  destination: Destination,
  encrypted: boolean
) {
  const addresses = yield* resolve(context, destination);

  const tls = encrypted
    ? {
        alpnProtocols: ["http/1.1"],
        ca: context.upstreamAuthority,
        rejectUnauthorized: true,
        servername: describe(destination),
      }
    : undefined;

  return yield* Effect.firstSuccessOf(
    addresses.map((address) =>
      connectTo(address, destination.port, context.limits.connectTimeout, tls)
    )
  ).pipe(
    Effect.mapError(
      (error) =>
        new Refusal({
          reason: `Cannot connect to ${formatAuthority(destination)}: ${messageOf(error)}`,
          status: 502,
        })
    )
  );
});
