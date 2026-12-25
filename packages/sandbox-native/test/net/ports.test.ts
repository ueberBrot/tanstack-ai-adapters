import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import { afterAll, describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import { uuidV4Unsafe } from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import type * as NetAddress from "effect/net/NetAddress";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import type * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { createCoverageTracker, createTrace } from "vitest-spock";
import { runSpockTrace } from "vitest-spock/node";

import { Listeners, listenOnLoopback } from "../../src/net/listener.ts";
import { publishThroughRelays } from "../../src/net/ports.ts";
import { reservedPorts } from "../../src/net/reservedPorts.ts";
import { hostWithCommands } from "../sandbox.test-utils.ts";
import {
  at,
  joinAs,
  messageEnd,
  openPorts,
  published,
  startRelay,
} from "./ports.test-utils.ts";
import {
  connectRequest,
  openClient,
  policyOf,
  proxyInScope,
  requestStatus,
  watchConnections,
} from "./sharedProxy.test-utils.ts";

const publishedPorts = openPorts(listenOnLoopback);

const relayNames = ["r1", "r2", "r3"] as const;

const clientNames = ["c1", "c2"] as const;

const resetOnInput = `
const socket = require("node:net").connect(Number(process.argv[1]), "127.0.0.1");
process.stdin.once("data", () => {
  socket.resetAndDestroy();
  process.stdin.destroy();
});`;

const resettingClient = Effect.fnUntraced(function* startClient(port: number) {
  const resets = yield* Deferred.make<Uint8Array>();

  const { exitCode } = yield* ChildProcess.make(
    process.execPath,
    ["-e", resetOnInput, String(port)],
    { stderr: "inherit", stdin: Stream.fromEffect(Deferred.await(resets)) }
  );

  return Deferred.succeed(resets, new Uint8Array([10])).pipe(
    Effect.andThen(exitCode)
  );
}, Effect.provide(hostWithCommands));

type RelayName = (typeof relayNames)[number];

type ClientName = (typeof clientNames)[number];

const Answer = Schema.Literals([
  "breaks the protocol",
  "joins",
  "joins late",
  "leaves",
  "refuses",
  "stays silent",
]);

type Relay = Effect.Success<ReturnType<typeof startRelay>>;

const repository = new URL("../../../..", import.meta.url).pathname;

const coverage = createCoverageTracker();

const traceClients = Effect.fnUntraced(function* traceClients(
  answers: readonly (typeof Answer.Type)[]
) {
  const ports = yield* publishedPorts;
  const running = new Map<RelayName, Relay>();

  const clients: string[] = [];

  const seen = {
    clients,
    questions: new Set<string>(),
    strangers: new Set<string>(),
  };

  const status: Record<ClientName, string> = { c1: "Away", c2: "Away" };

  const trace = createTrace({
    relays: [],
    status: { ...status },
    waiting: {},
  });

  const relays = () => [...running.keys()].toReversed();

  for (const name of relayNames.slice(0, answers.length)) {
    running.set(name, yield* startRelay(ports));

    trace.step("register", [name], { relays: relays() });
  }

  for (const client of clientNames) {
    const connection = yield* ports.connect;

    trace.step("accept", [client, "web"], {});

    const late: { readonly id: string; readonly relay: RelayName }[] = [];

    const end = Effect.gen(function* endClient() {
      clients.push(yield* connection.readAll);

      status[client] = "Closed";

      return { status: { ...status }, waiting: {} };
    });

    const join = Effect.fnUntraced(function* joinRelay(
      relay: RelayName,
      id: string
    ) {
      const server = yield* joinAs(ports, id, relay);

      yield* connection.readUntil((text) => text === relay);

      status[client] = "Joined";

      trace.step("join", [relay, client], {
        status: { ...status },
        waiting: {},
      });

      for (const old of [...late, { id, relay }]) {
        const stranger = yield* joinAs(ports, old.id, "stranger");

        seen.strangers.add(yield* stranger.readAll);

        trace.step("join_late", [old.relay, client], {
          status: { ...status },
        });
      }

      yield* server.sendAndEnd(" ends");

      trace.step("disconnect", [client], yield* end);
    });

    const endRelay = Effect.fnUntraced(function* endRelay(
      relay: RelayName,
      ends: Effect.Effect<unknown, Socket.SocketError>
    ) {
      yield* ends;

      running.delete(relay);

      trace.step("relay_ends", [relay], { relays: relays(), waiting: {} });
    });

    for (const [relay, { control, leave, question }] of [
      ...running,
    ].toReversed()) {
      const { id, text } = yield* question;

      seen.questions.add(text);

      trace.step("ask", [client], { waiting: { [client]: relay } });

      const answer = answers[relayNames.indexOf(relay)] ?? "refuses";

      if (answer === "joins") {
        yield* join(relay, id);

        break;
      }

      if (answer === "refuses") {
        yield* control.send(`refused ${id}${messageEnd}`);

        trace.step("refuse", [relay, client], { waiting: {} });
      } else if (answer === "leaves") {
        yield* endRelay(relay, leave);
      } else if (answer === "breaks the protocol") {
        yield* endRelay(
          relay,
          control
            .send(`refuse ${id}${messageEnd}`)
            .pipe(Effect.andThen(control.readAll))
        );
      } else {
        late.push(...(answer === "joins late" ? [{ id, relay }] : []));

        yield* TestClock.adjust("5 seconds");
      }
    }

    if (status[client] === "Away") {
      trace.step("give_up", [client], yield* end);
    }
  }

  return { seen, trace };
}, Effect.scoped);

const checkAgainstSpec = async (
  { trace }: Pick<Effect.Success<ReturnType<typeof traceClients>>, "trace">,
  model = "ports_trace"
) => {
  const { outcome, ...report } = await runSpockTrace(
    {
      ndjson: trace.toNdjson(),
      spec: "spec/sandbox_native/ports.spock",
      model,
    },
    { rootDir: repository }
  );

  coverage.record({ ...report, outcome }, trace.lines());

  return outcome;
};

const expectedOf = (answers: readonly (typeof Answer.Type)[]) => {
  const joined = relayNames[answers.lastIndexOf("joins")];
  const text = joined === undefined ? "" : `${joined} ends`;

  return {
    clients: [text, text],
    questions: new Set(answers.length > 0 ? [`open ${published}`] : []),
    strangers: new Set(joined === undefined ? [] : [""]),
  };
};

describe("the clients of a published port against spec/sandbox_native/ports.spock", () => {
  afterAll(() => {
    coverage.assertCoverage({
      requireActions: [
        "accept",
        "ask",
        "destroy",
        "disconnect",
        "finish",
        "give_up",
        "join",
        "join_late",
        "leave",
        "refuse",
        "register",
        "relay_ends",
        "server_ends",
        "stop_search",
      ],
    });
  });

  it.effect.each<{ readonly answers: readonly (typeof Answer.Type)[] }>([
    { answers: ["joins", "joins late", "leaves"] },
    { answers: ["refuses", "breaks the protocol", "stays silent"] },
  ])(
    "joins a client to one relay or closes it, when the relays answer $answers",
    Effect.fnUntraced(function* joinsAClient({ answers }) {
      const run = yield* traceClients(answers);

      expect(run.seen).toStrictEqual(expectedOf(answers));

      expect(
        yield* Effect.promise(async () => await checkAgainstSpec(run))
      ).toStrictEqual({ kind: "matches" });
    })
  );

  it.effect.prop(
    "joins each client to the newest relay with a server, whatever the other relays do",
    [Schema.Array(Answer).check(Schema.isMaxLength(relayNames.length))],
    ([answers]) =>
      Effect.gen(function* joinsTheNewest() {
        const run = yield* traceClients(answers);

        const { kind } = yield* Effect.promise(
          async () => await checkAgainstSpec(run)
        );

        return (
          kind === "matches" && Equal.equals(run.seen, expectedOf(answers))
        );
      }),
    { arbitrary: { runs: 15 } }
  );

  it.live.each(["destroy", "finish"] as const)(
    "keeps the end of an answer for a client that reads late, and a sandbox that closes does not wait for it: $0",
    Effect.fnUntraced(function* keepsTheEnd(action) {
      const watched = watchConnections();
      const sandbox = yield* Scope.make();

      const ports = yield* openPorts(watched.listen).pipe(
        Scope.provide(sandbox)
      );

      const relay = yield* startRelay(ports);
      const client = yield* ports.connect;
      const status = { c1: "Away", c2: "Away" };
      const trace = createTrace({ relays: [], waiting: {}, status });

      trace.step("register", ["r1"], { relays: ["r1"] });

      trace.step("accept", ["c1", "web"], {});

      yield* client.sendAndEnd("question");

      const { id } = yield* relay.question;

      trace.step("ask", ["c1"], { waiting: { c1: "r1" } });

      const server = yield* joinAs(ports, id);

      yield* server.readAll;

      trace.step("join", ["r1", "c1"], {
        status: { ...status, c1: "Joined" },
        waiting: {},
      });

      yield* watched.fill(server.send);

      yield* server.sendAndEnd("the end");

      yield* watched.endedUnread;

      trace.step("server_ends", ["c1"], {
        status: { ...status, c1: "Unread" },
      });

      if (action === "destroy") {
        yield* Scope.close(sandbox, Exit.void);
      }

      const received = yield* client.readAll;

      expect(received.endsWith("the end")).toBe(action === "finish");

      trace.step(action, action === "finish" ? ["c1"] : [], {
        status: { ...status, c1: "Closed" },
      });

      yield* Scope.close(sandbox, Exit.void);

      expect(
        yield* Effect.promise(async () => await checkAgainstSpec({ trace }))
      ).toStrictEqual({ kind: "matches" });
    })
  );

  it.effect(
    "closes a client after 15 seconds, however many relays do not answer",
    Effect.fnUntraced(function* closesAfterALimit() {
      const ports = yield* publishedPorts;
      const names = ["r1", "r2", "r3", "r4"] as const;
      const trace = createTrace({ relays: [], status: { c1: "Away" } });
      const relays: Relay[] = [];

      for (const [index, name] of names.entries()) {
        relays.unshift(yield* startRelay(ports));

        trace.step("register", [name], {
          relays: names.slice(0, index + 1).toReversed(),
        });
      }

      const client = yield* ports.connect;

      trace.step("accept", ["c1", "web"], { waiting: {} });

      for (const [index, { question }] of relays.slice(0, 3).entries()) {
        yield* question;

        trace.step("ask", ["c1"], { waiting: { c1: names[3 - index] } });

        yield* TestClock.adjust("5 seconds");
      }

      const received = yield* client.readAll;

      trace.step("stop_search", ["c1"], {
        status: { c1: "Closed" },
        waiting: {},
      });

      const oldest = relays[3]?.control;

      yield* oldest?.send(`bye${messageEnd}`) ?? Effect.void;

      expect({
        asked: yield* oldest?.readAll ?? Effect.succeed("no relay"),
        outcome: yield* Effect.promise(
          async () => await checkAgainstSpec({ trace }, "patience_trace")
        ),
        received,
      }).toStrictEqual({
        asked: `ready${messageEnd}`,
        outcome: { kind: "matches" },
        received: "",
      });
    })
  );

  it.effect(
    "asks no other relay for a client whose connection is gone",
    Effect.fnUntraced(function* stopsForAGoneClient() {
      const ports = yield* publishedPorts;
      const older = yield* startRelay(ports);
      const newer = yield* startRelay(ports);
      const trace = createTrace({ relays: [], status: { c1: "Away" } });

      trace.step("register", ["r1"], { relays: ["r1"] });

      trace.step("register", ["r2"], { relays: ["r2", "r1"] });

      const reset = yield* resettingClient(yield* ports.hostPortOf(published));

      trace.step("accept", ["c1", "web"], { waiting: {} });

      const { id } = yield* newer.question;

      trace.step("ask", ["c1"], { waiting: { c1: "r2" } });

      yield* reset;

      const stranger = yield* joinAs(ports, uuidV4Unsafe());

      yield* stranger.readAll;

      yield* TestClock.adjust("5 seconds");

      trace.step("leave", ["c1"], { status: { c1: "Closed" }, waiting: {} });

      const late = yield* joinAs(ports, id);

      expect(yield* late.readAll).toBe("");

      trace.step("join_late", ["r2", "c1"], { status: { c1: "Closed" } });

      yield* older.control.send(`bye${messageEnd}`);

      expect({
        asked: yield* older.control.readAll,
        outcome: yield* Effect.promise(
          async () => await checkAgainstSpec({ trace }, "patience_trace")
        ),
      }).toStrictEqual({
        asked: `ready${messageEnd}`,
        outcome: { kind: "matches" },
      });
    })
  );
});

describe("the ports socket", () => {
  it.effect.each<{ readonly first: string; readonly name: string }>([
    { first: `hello${messageEnd}`, name: "that is no message" },
    { first: "a".repeat(200), name: "that is too long" },
    { first: `join ${messageEnd}`, name: "without an id" },
    { first: `join ${uuidV4Unsafe()}${messageEnd}x`, name: "of an unknown id" },
    {
      first: `GET / HTTP/1.1\r\nHost: localhost${messageEnd}`,
      name: "that is a request",
    },
  ])(
    "closes a connection that starts with a line $name, and serves the next client",
    Effect.fnUntraced(function* closesAConnection({ first }) {
      const ports = yield* publishedPorts;
      const hostile = yield* openClient(ports.socket);

      yield* hostile.send(first);

      expect(yield* hostile.readAll).toBe("");

      const relay = yield* startRelay(ports);
      const client = yield* ports.connect;
      const { id } = yield* relay.question;

      yield* joinAs(ports, id, "served");

      expect(yield* client.readUntil((text) => text === "served")).toBe(
        "served"
      );
    })
  );

  it.effect(
    "closes a connection that says nothing for 10 seconds",
    Effect.fnUntraced(function* closesASilentConnection() {
      const ports = yield* publishedPorts;
      const silent = yield* openClient(ports.socket);

      yield* silent.send("rel");

      yield* startRelay(ports);

      yield* TestClock.adjust("10 seconds");

      expect(yield* silent.readAll).toBe("");
    })
  );

  it.effect(
    "takes an answer for an id only from the relay that got it",
    Effect.fnUntraced(function* takesAnAnswer() {
      const ports = yield* publishedPorts;
      const older = yield* startRelay(ports);
      const asked = yield* startRelay(ports);
      const client = yield* ports.connect;
      const { id } = yield* asked.question;

      yield* older.control.send(`refused ${id}${messageEnd}hello${messageEnd}`);

      yield* older.control.readAll;

      yield* joinAs(ports, id, "asked");

      expect(yield* client.readUntil((text) => text === "asked")).toBe("asked");
    })
  );

  it.effect(
    "keeps 256 relays and closes the next one, so a command cannot make the host ask without an end",
    Effect.fnUntraced(function* keepsAFewRelays() {
      const ports = yield* publishedPorts;

      yield* Effect.replicateEffect(startRelay(ports), 256, {
        concurrency: 16,
        discard: true,
      });

      const next = yield* openClient(ports.socket);

      yield* next.send(`relay${messageEnd}`);

      expect(yield* next.readAll).toBe("");
    })
  );

  it.effect(
    "takes a further command while 512 clients are joined",
    Effect.fnUntraced(function* takesAFurtherCommand() {
      const ports = yield* publishedPorts;
      const first = yield* startRelay(ports);

      for (const text of Arr.makeBy(512, String)) {
        const client = yield* ports.connect;
        const { id } = yield* first.question;

        yield* joinAs(ports, id, text);

        yield* client.readUntil((received) => received === text);
      }

      const further = yield* openClient(ports.socket);

      yield* further.send(`relay${messageEnd}`);

      expect(yield* further.readHead).toBe(`ready${messageEnd}`);
    })
  );

  it.effect(
    "waits for the first line of 512 connections and closes the next one, so a command cannot use up the files of the host",
    Effect.fnUntraced(function* waitsForAFew() {
      const ports = yield* publishedPorts;

      yield* Effect.replicateEffect(
        openClient(ports.socket).pipe(Effect.tap(({ send }) => send("rel"))),
        512,
        { discard: true }
      );

      const next = yield* openClient(ports.socket);

      expect(yield* next.readAll).toBe("");
    })
  );
});

describe("a published port on the host", () => {
  it.effect(
    "carries the bytes and the half-close of both sides",
    Effect.fnUntraced(function* carriesBytes() {
      const ports = yield* publishedPorts;
      const relay = yield* startRelay(ports);
      const client = yield* ports.connect;

      yield* client.sendAndEnd("question");

      const { id } = yield* relay.question;
      const server = yield* joinAs(ports, id);

      expect(yield* server.readAll).toBe("question");

      yield* server.sendAndEnd("answer after the end of the question");

      expect(yield* client.readAll).toBe(
        "answer after the end of the question"
      );
    })
  );

  it.effect(
    "keeps a joined client when the relay ends, and closes it when the sandbox closes",
    Effect.fnUntraced(function* keepsAJoinedClient() {
      const sandbox = yield* Scope.make();
      const ports = yield* publishedPorts.pipe(Scope.provide(sandbox));
      const relay = yield* startRelay(ports);
      const client = yield* ports.connect;
      const { id } = yield* relay.question;
      const server = yield* joinAs(ports, id, "one");

      yield* client.readUntil((text) => text === "one");

      yield* relay.leave;

      yield* server.send(" two");

      expect(yield* client.readUntil((text) => text === "one two")).toBe(
        "one two"
      );

      yield* Scope.close(sandbox, Exit.void);

      expect([yield* client.readAll, yield* server.readAll]).toStrictEqual([
        "one two",
        "",
      ]);
    })
  );

  it.effect(
    "closes a client that waits for a relay when the sandbox closes",
    Effect.fnUntraced(function* closesAWaitingClient() {
      const sandbox = yield* Scope.make();
      const ports = yield* publishedPorts.pipe(Scope.provide(sandbox));
      const relay = yield* startRelay(ports);
      const client = yield* ports.connect;

      const status = { c1: "Away", c2: "Away" };
      const trace = createTrace({ relays: [], waiting: {}, status });

      trace.step("register", ["r1"], { relays: ["r1"] });

      trace.step("accept", ["c1", "web"], {});

      yield* relay.question;

      trace.step("ask", ["c1"], { waiting: { c1: "r1" } });

      yield* Scope.close(sandbox, Exit.void);

      const received = yield* client.readAll;

      trace.step("destroy", [], {
        relays: [],
        status: { c1: "Closed", c2: "Away" },
        waiting: {},
      });

      const outcome = yield* Effect.promise(
        async () => await checkAgainstSpec({ trace })
      );

      expect({ outcome, received }).toStrictEqual({
        outcome: { kind: "matches" },
        received: "",
      });
    })
  );

  it.effect(
    "opens with a later connect(), when the first one could not open it",
    Effect.fnUntraced(function* opensLater() {
      const fs = yield* FileSystem.FileSystem;
      const path = `${yield* fs.makeTempDirectoryScoped()}/socket`;
      let refusals = 1;

      const { hostPortOf } = yield* publishThroughRelays(
        Listeners.Unix({ path }),
        (listener) => {
          if (Listeners.$is("Tcp")(listener) && refusals > 0) {
            refusals -= 1;

            return listenOnLoopback(Listeners.Unix({ path: "/dev/null/no" }));
          }

          return listenOnLoopback(listener);
        }
      );

      expect(yield* Effect.flip(hostPortOf(published))).toHaveProperty(
        "_tag",
        "SocketServerError"
      );

      expect(yield* hostPortOf(published)).toBeGreaterThan(0);
    }, Effect.provide(NodeFileSystem.layer))
  );

  it.effect(
    "serves 512 clients and closes the next one, while another port still serves",
    Effect.fnUntraced(function* limitsEachPort() {
      const ports = yield* publishedPorts;
      const silent = yield* startRelay(ports);

      yield* Effect.replicateEffect(
        ports.connect.pipe(Effect.tap(() => silent.question)),
        512,
        { discard: true }
      );

      const next = yield* ports.connect;

      expect(yield* next.readAll).toBe("");

      yield* openClient(at(yield* ports.hostPortOf(published + 1)));

      expect(yield* silent.question).toHaveProperty(
        "text",
        `open ${published + 1}`
      );
    })
  );

  it.live.each([
    {
      name: "the sandbox closes",
      stop: (sandbox: Scope.Closeable) => Scope.close(sandbox, Exit.void),
    },
    {
      name: "its only caller stops",
      stop: (_: Scope.Closeable, connecting: Fiber.Fiber<unknown, unknown>) =>
        Fiber.interrupt(connecting),
    },
  ])(
    "leaves no port open and warns about nothing, when $name during the first connect()",
    Effect.fnUntraced(function* stopsWhileItOpens({ stop }) {
      const sandbox = yield* Scope.make();

      yield* Effect.addFinalizer(() => Scope.close(sandbox, Exit.void));

      const listening = yield* Deferred.make<NetAddress.SocketAddress>();
      const messages: unknown[] = [];

      const logger = Logger.make(({ message }) => {
        messages.push(message);
      });

      const { hostPortOf } = yield* openPorts((listener) =>
        listenOnLoopback(listener).pipe(
          Effect.tap(({ address }) =>
            Listeners.$is("Tcp")(listener)
              ? Deferred.succeed(listening, address)
              : Effect.void
          )
        )
      ).pipe(Scope.provide(sandbox));

      const reserved = [...reservedPorts];

      const connecting = yield* hostPortOf(published).pipe(
        Effect.provide(Logger.layer([logger])),
        Effect.forkScoped
      );

      const address = yield* Deferred.await(listening);

      yield* stop(sandbox, connecting);

      expect(Exit.hasInterrupts(yield* Fiber.await(connecting))).toBeTruthy();

      expect(yield* Effect.flip(openClient(address))).toHaveProperty(
        "_tag",
        "SocketError"
      );

      expect([...reservedPorts]).toStrictEqual(reserved);
      expect(messages).toStrictEqual([]);
    })
  );

  it.effect(
    "is one port for every connect(), which no proxy tunnels to, until the sandbox closes",
    Effect.fnUntraced(function* isOnePort() {
      const sandbox = yield* Scope.make();
      const ports = yield* publishedPorts.pipe(Scope.provide(sandbox));

      const [port, again, other] = yield* Effect.all(
        [
          ports.hostPortOf(published),
          ports.hostPortOf(published),
          ports.hostPortOf(published + 1),
        ],
        { concurrency: "unbounded" }
      );

      expect([again, other === port]).toStrictEqual([port, false]);

      const proxy = yield* proxyInScope;

      const channel = yield* proxy.attach(
        policyOf("127.0.0.1", "localhost"),
        Listeners.Tcp()
      );

      expect(
        yield* requestStatus(
          channel.address,
          connectRequest(`127.0.0.1:${port}`)
        )
      ).toBe(403);

      yield* Scope.close(sandbox, Exit.void);

      expect(reservedPorts.has(port)).toBeFalsy();

      expect(yield* Effect.flip(openClient(at(port)))).toHaveProperty(
        "_tag",
        "SocketError"
      );
    })
  );
});
