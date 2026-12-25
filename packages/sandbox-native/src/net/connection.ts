import * as NodeSocket from "@effect/platform-node-shared/NodeSocket";
import * as Bytes from "effect/Bytes";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { constTrue } from "effect/Function";
import type * as HttpStatus from "effect/http/HttpStatus";
import type * as Dns from "effect/net/Dns";
import * as Host from "effect/net/Host";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Pull from "effect/Pull";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";

import { isPublicAddress } from "./address.ts";
import { Blocked, blockedReport, reportHost, reportPath } from "./blocked.ts";
import { advanceBody, startBody } from "./http/body.ts";
import type { BodyFraming, BodyProgress } from "./http/body.ts";
import { Refusal, textResponse } from "./http/refusal.ts";
import { arrivals, relay } from "./http/relay.ts";
import {
  clientResponseHead,
  forwardHead,
  parseRequestHead,
} from "./http/request.ts";
import type { ProxyRequest } from "./http/request.ts";
import {
  copyAll,
  discardAll,
  encodeLatin1,
  readHead,
  untilClosed,
} from "./http/stream.ts";
import type { BytePull } from "./http/stream.ts";
import { writerClosedWhen, writesWithin } from "./http/writer.ts";
import type { ByteWriter, Destination } from "./http/writer.ts";
import { withoutOwnAddresses } from "./ownAddress.ts";
import { allowsAddress, allowsBridge, allowsHost } from "./policy/policy.ts";
import type { Policy } from "./policy/policy.ts";
import { publishedPorts, reservedPorts } from "./reservedPorts.ts";

export interface Limits {
  readonly idleTimeout: Duration.Input;
  readonly connectTimeout: Duration.Input;
  readonly headTimeout: Duration.Input;
  readonly maxHeadBytes: number;
}

export interface ConnectionContext {
  readonly blocked: Effect.Effect<readonly Blocked[]>;
  readonly dns: Dns.Dns["Service"];
  readonly limits: Limits;
  readonly policy: Policy;
  readonly report: (blocked: Blocked) => Effect.Effect<void>;
}

type ForwardRequest = Extract<ProxyRequest, { readonly _tag: "Forward" }>;

const connectionEstablished = "HTTP/1.1 200 Connection Established\r\n\r\n";

const closedUnanswered = new Refusal({
  reason: "The connection to the server ended before it answered",
  status: "BadGateway",
});

const relayResponse: (
  upstream: BytePull,
  writer: Socket.Writer,
  maxHeadBytes: number,
  answered: Ref.Ref<boolean>,
  pending?: Uint8Array
) => Effect.Effect<void, Refusal | Socket.SocketError> = (
  upstream,
  writer,
  maxHeadBytes,
  answered,
  pending
) =>
  readHead(upstream, maxHeadBytes, pending).pipe(
    Effect.catchTag("Refusal", () =>
      Effect.fail(
        new Refusal({
          reason: `The response head is larger than ${maxHeadBytes} bytes`,
          status: "BadGateway",
        })
      )
    ),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail(closedUnanswered),
        onSome: ({ head, rest }) => {
          const { final, text } = clientResponseHead(head);

          return final
            ? Ref.set(answered, true).pipe(
                Effect.andThen(
                  writer.write(Bytes.concat([encodeLatin1(text), rest]))
                ),
                Effect.andThen(copyAll(upstream, writer))
              )
            : writer
                .write(encodeLatin1(text))
                .pipe(
                  Effect.andThen(
                    relayResponse(
                      upstream,
                      writer,
                      maxHeadBytes,
                      answered,
                      rest
                    )
                  )
                );
        },
      })
    )
  );

const lookup = Effect.fnUntraced(function* lookup(
  { dns, policy }: ConnectionContext,
  name: string,
  destination: Host.HostPort
) {
  const addresses = yield* dns.lookup(name).pipe(
    Effect.mapError(
      (dnsError) =>
        new Refusal({
          reason: `Cannot resolve ${name}: ${dnsError.reason}`,
          status: "BadGateway",
        })
    )
  );

  const refused = addresses.find((address) => !allowsAddress(policy, address));

  if (refused !== undefined) {
    return yield* new Blocked({
      reason: `${name} resolves to ${NetAddress.formatIp(refused)}, which is not a public address`,
      destination,
    });
  }

  return addresses;
});

const resolve = Effect.fnUntraced(function* resolve(
  context: ConnectionContext,
  destination: Host.HostPort
) {
  const { host, port } = destination;

  if (
    NetAddress.isIpAddress(host) &&
    allowsBridge(context.policy, destination)
  ) {
    return [host] as const;
  }

  if (!allowsHost(context.policy, host)) {
    return yield* new Blocked({
      reason: `${Host.formatHost(host)} is not ${context.policy.allow === "all" ? "a public address" : "on the allow-list"}`,
      destination,
    });
  }

  const addresses = NetAddress.isIpAddress(host)
    ? [host]
    : yield* lookup(context, host, destination);

  if (
    (reservedPorts.has(port) || publishedPorts.has(port)) &&
    addresses.some((address) => !isPublicAddress(address))
  ) {
    return yield* new Blocked({
      reason: `${Host.formatHostPort(destination)} is a sandbox proxy channel, another sandbox's tool bridge or a published port of a sandbox`,
      destination,
    });
  }

  return yield* withoutOwnAddresses(context.policy, destination, addresses);
});

const awaitsEveryWrite = { writableHighWaterMark: 0 };

const connectTo = Effect.fnUntraced(function* connectToAddress(
  address: NetAddress.IpAddress,
  port: number,
  { connectTimeout, idleTimeout }: Limits
) {
  const attempt = yield* Scope.fork(yield* Effect.scope);

  return yield* Effect.gen(function* openSocket() {
    const socket = yield* NodeSocket.makeNet({
      ...awaitsEveryWrite,
      allowHalfOpen: true,
      host: NetAddress.formatIp(address),
      openTimeout: connectTimeout,
      port,
    });

    const pull = yield* Socket.readerBytes(socket);

    yield* writerClosedWhen(socket, constTrue);

    return {
      pull: untilClosed(pull),
      socket: writesWithin(socket, idleTimeout),
    };
  }).pipe(
    Scope.provide(attempt),
    Effect.onError((cause) => Scope.close(attempt, Exit.failCause(cause)))
  );
});

const connect = Effect.fnUntraced(function* connect(
  context: ConnectionContext,
  destination: Host.HostPort
) {
  const addresses = yield* resolve(context, destination).pipe(
    Effect.catchTag("Blocked", (blocked) =>
      Effect.andThen(
        context.report(blocked),
        Effect.fail(
          new Refusal({
            reason: `Blocked by the sandbox network policy: ${blocked.reason}`,
            status: "Forbidden",
          })
        )
      )
    )
  );

  return yield* Effect.firstSuccessOf(
    addresses.map((address) =>
      connectTo(address, destination.port, context.limits)
    )
  ).pipe(
    Effect.mapError(
      (socketError) =>
        new Refusal({
          reason: `Cannot connect to ${Host.formatHostPort(destination)}: ${socketError.message}`,
          status: "BadGateway",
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
          status: "RequestTimeout",
        })
      ),
  });

const sendBody = Effect.fnUntraced(function* sendBody(
  pull: BytePull,
  writer: ByteWriter<Refusal | Socket.SocketError>,
  framing: BodyFraming,
  first: Uint8Array
) {
  let state = startBody(framing);
  let bytes = first;

  for (;;) {
    const advanced: BodyProgress = yield* Effect.fromResult(
      advanceBody(state, bytes)
    );

    if (advanced.length > 0) {
      yield* writer.write(bytes.subarray(0, advanced.length));
    }

    ({ state } = advanced);

    if (Predicate.isTagged(state, "Done")) {
      return;
    }

    bytes = Bytes.concat(
      yield* pull.pipe(
        Pull.catchDone(() =>
          Effect.fail(
            new Refusal({
              reason:
                "The client stopped sending before the request body ended",
              status: "BadRequest",
            })
          )
        )
      )
    );
  }
});

const unreadBytesDiscardedFor = "1 second";

const answerWrittenWithin = "1 second";

const writeText = (
  writer: Socket.Writer,
  status: HttpStatus.Literal,
  text: string
) =>
  Effect.timeoutOption(
    writer.write(textResponse(status, text)),
    answerWrittenWithin
  );

const sendRequest = Effect.fnUntraced(function* sendRequest(
  pull: BytePull,
  upstream: Destination<Refusal | Socket.SocketError>,
  request: ForwardRequest,
  rest: Uint8Array,
  untilAnswerEnds: Effect.Effect<void, Refusal>
) {
  const writer = yield* upstream.writer;

  yield* writer.write(encodeLatin1(forwardHead(request)));

  yield* sendBody(pull, writer, request.body, rest);

  yield* discardAll(pull);

  yield* untilAnswerEnds;
});

const reportPage = ({ blocked }: ConnectionContext, request: ProxyRequest) =>
  Predicate.isTagged(request, "Forward") &&
  request.method === "GET" &&
  request.path === reportPath
    ? blocked.pipe(Effect.map(blockedReport))
    : Effect.fail(
        new Refusal({
          reason: `${reportHost} has only the page http://${reportHost}${reportPath}, for a GET request without a tunnel, as curl sends it`,
          status: "NotFound",
        })
      );

const handle = Effect.fnUntraced(function* handle(
  context: ConnectionContext,
  client: Socket.Socket,
  pull: BytePull
) {
  const received = yield* readHead(pull, context.limits.maxHeadBytes).pipe(
    headTimeout(context.limits)
  );

  if (Option.isNone(received)) {
    return;
  }

  const { head, rest } = received.value;
  const request = yield* Effect.fromResult(parseRequestHead(head));

  if (request.destination.host === reportHost) {
    const page = yield* reportPage(context, request);

    yield* writeText(yield* client.writer, "Ok", page);

    return;
  }

  const upstream = yield* connect(context, request.destination);
  const { idleTimeout, maxHeadBytes } = context.limits;
  const { counted, untilIdle } = yield* arrivals(idleTimeout);

  if (Predicate.isTagged(request, "Connect")) {
    const halfClosed = yield* Deferred.make<boolean>();

    const relayToEnd = (
      from: BytePull,
      to: Destination<Refusal | Socket.SocketError>,
      first: string | Uint8Array
    ) =>
      relay(counted(from), to, first).pipe(
        Effect.catchTag("Refusal", () => Effect.void),
        Effect.andThen(Deferred.succeed(halfClosed, true))
      );

    yield* Effect.all(
      [
        relayToEnd(pull, upstream.socket, rest),
        relayToEnd(upstream.pull, client, connectionEstablished),
      ],
      { concurrency: 2, discard: true }
    ).pipe(
      Effect.raceFirst(
        Deferred.await(halfClosed).pipe(Effect.andThen(untilIdle))
      )
    );

    return;
  }

  const answered = yield* Ref.make(false);

  const untilAnswerEnds = untilIdle.pipe(
    Effect.andThen(Ref.get(answered)),
    Effect.filterOrFail(
      (final) => final,
      () =>
        new Refusal({
          reason: `${Host.formatHostPort(request.destination)} did not answer within ${Duration.format(Duration.fromInputUnsafe(idleTimeout))} after the client closed its side`,
          status: "GatewayTimeout",
        })
    ),
    Effect.asVoid
  );

  yield* sendRequest(
    pull,
    upstream.socket,
    request,
    rest,
    untilAnswerEnds
  ).pipe(
    Effect.scoped,
    Effect.catchTag("Refusal", (refusal) =>
      Effect.flatMap(Ref.get(answered), (final) =>
        final ? untilAnswerEnds : Effect.fail(refusal)
      )
    ),
    Effect.raceFirst(
      client.writer.pipe(
        Effect.flatMap((writer) =>
          relayResponse(counted(upstream.pull), writer, maxHeadBytes, answered)
        )
      )
    ),
    Effect.catchTag("SocketError", (error) =>
      Effect.flatMap(Ref.get(answered), (final) =>
        Effect.fail(final ? error : closedUnanswered)
      )
    )
  );
});

const answer = Effect.fnUntraced(function* answer(
  context: ConnectionContext,
  client: Socket.Socket,
  pull: BytePull
) {
  const writer = yield* writerClosedWhen(client, Exit.hasInterrupts);

  yield* handle(context, client, pull).pipe(
    Effect.catchTag("Refusal", ({ reason, status }) =>
      writeText(writer, status, reason)
    )
  );
});

export const serveConnection = (context: ConnectionContext) =>
  Effect.fnUntraced(
    function* serve(client: Socket.Socket) {
      const pull = untilClosed(yield* Socket.readerBytes(client));

      yield* Effect.scoped(answer(context, client, pull));

      yield* discardAll(pull).pipe(
        Effect.timeoutOption(unreadBytesDiscardedFor)
      );
    },
    Effect.scoped,
    Effect.catchTag("SocketError", () => Effect.void)
  );
