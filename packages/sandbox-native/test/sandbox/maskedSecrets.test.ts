import { beforeAll, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Host from "effect/net/Host";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { createTrace } from "vitest-spock";
import { runSpockTrace } from "vitest-spock/node";

import { Authority } from "../../src/net/authority.ts";
import { outputOf, runtimes } from "../hostProcess.test-utils.ts";
import { tlsServer } from "../net/masking.test-utils.ts";
import { isSupported } from "../platform.test-utils.ts";
import { fileOf, onHost, startUpstream } from "../sandbox.test-utils.ts";

const realValue = "real-k1-value";

const Observed = Schema.fromJsonString(
  Schema.Struct({
    answers: Schema.Array(Schema.String),
    deniedValue: Schema.String,
    given: Schema.String,
    placeholder: Schema.String,
    placeholderAfterResume: Schema.String,
    trust: Schema.Struct({
      certificates: Schema.Number,
      exitCode: Schema.Number,
      kept: Schema.Boolean,
      left: Schema.Boolean,
    }),
  })
);

const requests = [
  { box: "b1", host: "h1", path: "/curl", place: "Credentials" },
  { box: "b1", host: "h1", path: "/node", place: "Credentials" },
  { box: "b1", host: "h1", path: "/search", place: "Elsewhere" },
  { box: "b1", host: "h2", path: "/unlisted", place: "Credentials" },
  { box: "b2", host: "h1", path: "/denied", place: "Credentials" },
  { box: "b1", host: "h1", path: "/plain", place: "PlainHttp" },
  { box: "b1", host: "h1", path: "/resumed", place: "Credentials" },
] as const;

const secretIn = (text: string) => {
  if (text.includes(realValue)) {
    return { Real: "k1" };
  }

  return /masked-[0-9a-f]{32}/u.test(text) ? { Placeholder: "k1" } : "Plain";
};

const runMaskedHost = (command: string) =>
  Effect.gen(function* startServersAndHost() {
    const fs = yield* FileSystem.FileSystem;

    const server = yield* tlsServer(
      Result.getOrThrow(Host.domainNameFromString("localhost"))
    );

    const plain = yield* Effect.acquireRelease(
      Effect.promise(async () => await startUpstream("127.0.0.1", "/plain")),
      ({ close }) => Effect.promise(close)
    );

    const trusted = yield* fs.makeTempFileScoped({ suffix: ".pem" });

    yield* fs.writeFileString(trusted, server.certificate);

    const output = yield* Effect.promise(
      async () =>
        await outputOf(command, "maskedHost.ts", "9 seconds", {
          HTTPS_PORT: String(server.port),
          HTTP_PORT: String(plain.port),
          K1_SECRET: realValue,
          NODE_EXTRA_CA_CERTS: trusted,
        })
    );

    const inPlain = yield* Effect.promise(plain.next);
    const inTls = yield* server.received;

    return {
      observed: Schema.decodeSync(Observed)(output),
      received: [
        ...inTls.slice(0, -1),
        inPlain._tag === "Received" ? inPlain.head : "",
        ...inTls.slice(-1),
      ],
    };
  }).pipe(Effect.scoped, Effect.provide(Authority.layer));

type Run = Effect.Success<ReturnType<typeof runMaskedHost>>;

const traceOf = ({ observed, received }: Run) => {
  const trace = createTrace({
    "phase[b1]": "Absent",
    "phase[b2]": "Absent",
    proxy: "Stopped",
  });

  trace.step("start_proxy", { proxy: "Up" });

  for (const [box, provider, inside, rule] of [
    ["b1", "p1", observed.placeholder, { Masked: ["h1"] }],
    ["b2", "p2", observed.deniedValue, "Denied"],
  ] as const) {
    trace.step("begin_create", [box], { [`phase[${box}]`]: "Creating" });

    trace.step("create", [box], {
      [`allowed[${box}]`]: ["h1", "h2"],
      [`env[${box}]`]: inside === "" ? [] : [secretIn(inside)],
      [`phase[${box}]`]: "Live",
      [`provider[${box}]`]: { Some: provider },
      [`secrets[${box}]`]: [["k1", rule]],
    });
  }

  for (const [index, { box, host, path, place }] of requests.entries()) {
    if (path === "/resumed") {
      trace.step("destroy", [box], { [`phase[${box}]`]: "Destroyed" });

      trace.step("resume", [box], {
        [`env[${box}]`]: [secretIn(observed.placeholderAfterResume)],
        [`phase[${box}]`]: "Live",
      });
    }

    trace.step("run", [box], { [`command[${box}]`]: "Running" });

    trace.step("send", [box, host, place, { Placeholder: "k1" }, box]);

    const payload = secretIn(received[index] ?? "");

    trace.step("forward", [box], {
      [`command[${box}]`]: "Running",
      wire: { Some: { from: box, host, payload, place } },
    });

    if (observed.answers[index]?.includes(realValue) === true) {
      trace.step("echo", [box]);
    }

    trace.step("finish", [box], { [`command[${box}]`]: "Idle" });
  }

  return trace;
};

describe.skipIf(!isSupported).each(runtimes)(
  "a sandbox with a masked secret in a $name host process",
  ({ command }) => {
    let run: Run;

    beforeAll(async () => {
      run = await onHost(runMaskedHost(command));
    });

    it("gives commands a placeholder, which no sandbox without the mask and no later run shares", () => {
      const { deniedValue, given, placeholder, placeholderAfterResume } =
        run.observed;

      const placeholders = [placeholder, given, placeholderAfterResume];

      expect(
        placeholders.filter((text) => !/^masked-[0-9a-f]{32}$/u.test(text))
      ).toStrictEqual([]);

      expect(new Set(placeholders).size).toBe(3);
      expect(deniedValue).toBe("");
    });

    it("answers every request, and curl and Node.js trust the proxy for the listed host without a flag", () => {
      expect(
        run.observed.answers.map((answer) => answer.split("?")[0])
      ).toStrictEqual(requests.map(({ path }) => path));
    });

    it("puts the real value only into credential headers of HTTPS requests to the listed host, as spec/sandbox-native.spock says", async () => {
      expect(run.received.map(secretIn)).toStrictEqual(
        requests.map(({ path }) =>
          ["/curl", "/node", "/resumed"].includes(path)
            ? { Real: "k1" }
            : { Placeholder: "k1" }
        )
      );

      const { outcome } = await runSpockTrace(
        {
          model: "provider",
          ndjson: traceOf(run).toNdjson(),
          spec: "spec/sandbox-native.spock",
        },
        { rootDir: fileOf(new URL("../../../..", import.meta.url)) }
      );

      expect(outcome).toStrictEqual({ kind: "matches" });
    });

    it("trusts the proxy and the roots of the system through a file that commands cannot change and that goes with the sandbox", () => {
      const { certificates, exitCode, kept, left } = run.observed.trust;

      expect(certificates).toBeGreaterThan(1);
      expect(exitCode).not.toBe(0);
      expect({ kept, left }).toStrictEqual({ kept: true, left: false });
    });
  }
);
