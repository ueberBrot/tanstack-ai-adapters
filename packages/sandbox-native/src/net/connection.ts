import * as Bytes from "effect/Bytes";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Pull from "effect/Pull";
import * as Ref from "effect/Ref";
import type * as Result from "effect/Result";
import type * as Socket from "effect/socket/Socket";

import { advanceBody, startBody } from "./body.ts";
import type { BodyFraming, BodyProgress } from "./body.ts";
import { clientResponseHead, forwardHead } from "./heads.ts";
import type { Policy } from "./policy.ts";
import { Refusal, refusalResponse } from "./refusal.ts";
import { parseRequestHead, parseTunneledHead } from "./request.ts";
import type {
  Destination,
  ForwardRequest,
  NamedDestination,
} from "./request.ts";
import { copyAll, discardAll, encodeLatin1, readHead } from "./stream.ts";
import type { BytePull } from "./stream.ts";
import { connect, openReader, writerClosedOnInterrupt } from "./upstream.ts";
import type { ConnectionContext, Limits } from "./upstream.ts";

interface Client extends Effect.Success<ReturnType<typeof openReader>> {
  readonly socket: Socket.Socket;
  readonly writer: Socket.Writer;
}

const connectionEstablished = new TextEncoder().encode(
  "HTTP/1.1 200 Connection Established\r\n\r\n"
);

const relay = Effect.fnUntraced(function* relayOneWay(
  pull: BytePull,
  to: Socket.Socket,
  first: Uint8Array
) {
  const writer = yield* to.writer;

  if (first.length > 0) {
    yield* writer.write(first);
  }

  yield* copyAll(pull, writer);
}, Effect.scoped);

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
          status: 502,
        })
      )
    ),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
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

const sendBody = Effect.fnUntraced(function* sendBody(
  pull: BytePull,
  writer: Socket.Writer,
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

    if (state._tag === "Done") {
      return;
    }

    bytes = Bytes.concat(
      yield* pull.pipe(
        Pull.catchDone(() =>
          Effect.fail(
            new Refusal({
              reason:
                "The client stopped sending before the request body ended",
              status: 400,
            })
          )
        )
      )
    );
  }
});

const unreadBytesDiscardedFor = "1 second";

const sendRequest = Effect.fnUntraced(function* sendRequest(
  pull: BytePull,
  upstream: Socket.Socket,
  request: ForwardRequest,
  rest: Uint8Array
) {
  const writer = yield* upstream.writer;

  yield* writer.write(encodeLatin1(forwardHead(request)));

  yield* sendBody(pull, writer, request.body, rest);

  yield* discardAll(pull);

  return yield* Effect.never;
});

const receive = <Request>(
  { limits }: ConnectionContext,
  pull: BytePull,
  parse: (head: string) => Result.Result<Request, Refusal>
) =>
  readHead(pull, limits.maxHeadBytes).pipe(
    headTimeout(limits),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeedNone,
        onSome: ({ head, rest }) =>
          Effect.fromResult(parse(head)).pipe(
            Effect.map((request) => Option.some({ request, rest }))
          ),
      })
    )
  );

const forward = Effect.fnUntraced(function* forwardRequest(
  context: ConnectionContext,
  { pull, writer }: Client,
  request: ForwardRequest,
  rest: Uint8Array
) {
  const upstream = yield* connect(
    context,
    request.destination,
    request.encrypted
  );

  const answered = yield* Ref.make(false);

  yield* sendRequest(pull, upstream.socket, request, rest).pipe(
    Effect.scoped,
    Effect.catchTag("Refusal", (refusal) =>
      Effect.flatMap(Ref.get(answered), (final) =>
        final ? Effect.never : Effect.fail(refusal)
      )
    ),
    Effect.raceFirst(
      relayResponse(
        upstream.pull,
        writer,
        context.limits.maxHeadBytes,
        answered
      )
    )
  );
});

const tunnel = Effect.fnUntraced(function* tunnelTo(
  context: ConnectionContext,
  { pull, socket }: Client,
  destination: Destination,
  rest: Uint8Array
) {
  const upstream = yield* connect(context, destination, false);

  yield* Effect.all(
    [
      relay(pull, upstream.socket, rest),
      relay(upstream.pull, socket, connectionEstablished),
    ],
    { concurrency: 2, discard: true }
  );
});

const unmask = Effect.fnUntraced(function* endTlsAndForward(
  context: ConnectionContext,
  client: Client,
  { identityOf, masks }: NonNullable<Policy["masking"]>,
  destination: NamedDestination,
  rest: Uint8Array
) {
  if (rest.length > 0) {
    yield* new Refusal({
      reason: `Wait for the answer to CONNECT before the TLS handshake with ${destination.host.name}`,
      status: 400,
    });
  }

  yield* client.writer.write(connectionEstablished);

  yield* client
    .upgrade({
      ...(yield* identityOf(destination.host.name)),
      alpnProtocols: ["http/1.1"],
    })
    .pipe(headTimeout(context.limits));

  const received = yield* receive(
    context,
    client.pull,
    parseTunneledHead(destination)
  );

  if (Option.isSome(received)) {
    const { request, rest: body } = received.value;

    yield* forward(context, client, masks.reveal(request), body);
  }
});

const handle = Effect.fnUntraced(function* handle(
  context: ConnectionContext,
  client: Client
) {
  const received = yield* receive(context, client.pull, parseRequestHead);

  if (Option.isNone(received)) {
    return;
  }

  const { request, rest } = received.value;
  const { masking } = context.policy;

  if (request._tag === "Forward") {
    yield* forward(context, client, request, rest);
  } else if (masking?.masks.covers(request.destination) === true) {
    yield* unmask(context, client, masking, request.destination, rest);
  } else {
    yield* tunnel(context, client, request.destination, rest);
  }
});

const answer = Effect.fnUntraced(function* answer(
  context: ConnectionContext,
  socket: Socket.Socket,
  reader: Effect.Success<ReturnType<typeof openReader>>
) {
  const writer = yield* writerClosedOnInterrupt(socket);

  yield* handle(context, { ...reader, socket, writer }).pipe(
    Effect.catchTag("Refusal", (refusal) =>
      writer.write(refusalResponse(refusal))
    )
  );
});

export const serveConnection = (context: ConnectionContext) =>
  Effect.fnUntraced(
    function* serve(client: Socket.Socket) {
      const reader = yield* openReader(client);

      yield* Effect.scoped(answer(context, client, reader));

      yield* discardAll(reader.pull).pipe(
        Effect.timeoutOption(unreadBytesDiscardedFor)
      );
    },
    Effect.scoped,
    Effect.catchTag("SocketError", () => Effect.void)
  );
