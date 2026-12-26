import * as NodeSocketServer from "@effect/platform-node-shared/NodeSocketServer";
import { describe, expect, it } from "@effect/vitest";
import { InternalLogger } from "@tanstack/ai/adapter-internals";
import type { Logger } from "@tanstack/ai/adapter-internals";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { Listeners } from "../../src/net/listener.ts";
import { Platform } from "../../src/platform/platform.ts";
import { RulesRefused } from "../../src/platform/rules.ts";
import { createProvider } from "../../src/sandbox/provider.ts";
import { startRuntime } from "../../src/sandbox/runtime.ts";
import {
  closedPort,
  policyOf,
  proxyOf,
} from "../net/sharedProxy.test-utils.ts";
import { isSupported, native, nativeSandbox } from "../platform.test-utils.ts";
import {
  destroyWhenScopeCloses,
  spyOnConsoleLog,
} from "../sandbox.test-utils.ts";

type Warning = Parameters<Logger["warn"]>;

const collectWarnings = () => {
  const warnings: Warning[] = [];

  const logger = {
    warn: (...warning: Warning) => {
      warnings.push(warning);
    },
  };

  return { logger, warnings };
};

const watchingWith = (watch: Platform["Service"]["watch"]) =>
  Layer.effect(
    Platform,
    Platform.useSync((platform) => Platform.of({ ...platform, watch }))
  ).pipe(Layer.provide(native.layer));

const failingWatch = watchingWith((_root, { onReady }) =>
  Stream.unwrap(
    Effect.sync(() => {
      onReady();

      return Stream.fail(new RulesRefused({ message: "it ended" }));
    })
  )
);

const watchOfTwoFiles = watchingWith((_root, { onReady }) =>
  Stream.fromEffectDrain(Effect.sync(onReady)).pipe(
    Stream.concat(
      Stream.make(
        { _tag: "Create" as const, path: "one" },
        { _tag: "Create" as const, path: "two" }
      )
    ),
    Stream.concat(Stream.never)
  )
);

const boxSeeingTwoFiles = (logger: Pick<Logger, "warn">) =>
  destroyWhenScopeCloses(
    async () =>
      await createProvider(
        native.name,
        watchOfTwoFiles,
        Result.getOrThrow(native.decodeOptions({ logger }))
      ).create({})
  );

type WatchWithPromises = (
  path: string,
  onEvent: (event: { readonly path: string }) => Promise<void>
) => Promise<{ readonly stop: () => Promise<void> }>;

const loggingLayer = Layer.merge(
  native.layer,
  Layer.effectDiscard(Effect.logWarning("it starts"))
);

const onBlocked = () => {
  throw new Error("the app failed", { cause: new Error("its disk is full") });
};

const listenWithClosedAddress = Effect.fnUntraced(function* listenElsewhere() {
  const server = yield* NodeSocketServer.make({ host: "127.0.0.1", port: 0 });
  const port = yield* closedPort;

  return {
    ...server,
    address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", port),
  };
});

const attachToClosedPort = Effect.gen(function* attachToClosedPort() {
  const proxy = yield* proxyOf({ listen: listenWithClosedAddress });

  yield* proxy.attach(policyOf(), Listeners.Tcp());
}).pipe(Effect.scoped);

const refusedConnection: unknown = expect.stringMatching(/: .*ECONNREFUSED/u);

const Messages = Schema.Array(
  Schema.String.check(Schema.isPattern(/^[a-z ]{1,20}$/u))
).check(Schema.isMaxLength(4));

const nestedError = (messages: readonly string[]) =>
  Arr.reduceRight(messages, Option.none<Error>(), (cause, message) =>
    Option.some(new Error(message, { cause: Option.getOrUndefined(cause) }))
  );

const withoutMessage = (error: Error, code?: string) =>
  Object.assign(error, { message: "", ...(code !== undefined && { code }) });

describe.skipIf(!isSupported)("the logger option", () => {
  it.live(
    "gets a failed network.onBlocked with its reason, and the console gets nothing",
    Effect.fnUntraced(function* getsAFailedOnBlocked() {
      const { logger, warnings } = collectWarnings();
      const log = yield* spyOnConsoleLog;

      const box = yield* destroyWhenScopeCloses(
        async () =>
          await nativeSandbox({
            logger,
            network: { onBlocked },
          }).create({})
      );

      yield* Effect.promise(async () => {
        await box.process.exec("curl -s http://one.test/");

        await expect
          .poll(() => warnings)
          .toStrictEqual([
            [
              "network.onBlocked failed",
              { error: "the app failed: its disk is full" },
            ],
          ]);
      });

      expect(log).not.toHaveBeenCalled();
    })
  );

  it.live(
    "gets the end of a watcher with its reason, and the console gets nothing",
    Effect.fnUntraced(function* getsTheEndOfAWatcher() {
      const { logger, warnings } = collectWarnings();
      const log = yield* spyOnConsoleLog;

      const provider = createProvider(
        native.name,
        failingWatch,
        Result.getOrThrow(native.decodeOptions({ logger }))
      );

      const box = yield* destroyWhenScopeCloses(
        async () => await provider.create({})
      );

      yield* Effect.promise(async () => {
        await box.fs.watch?.(".", () => {});

        await expect
          .poll(() => warnings)
          .toStrictEqual([
            [
              expect.stringMatching(/^fs\.watch of .* gets no more events/u),
              { error: "it ended" },
            ],
          ]);
      });

      expect(log).not.toHaveBeenCalled();
    })
  );

  it.live(
    "gets each failure of an fs.watch callback with its reason, and the watch goes on",
    Effect.fnUntraced(function* getsFailedWatchCallback() {
      const { logger, warnings } = collectWarnings();
      const log = yield* spyOnConsoleLog;
      const seen: string[] = [];
      const box = yield* boxSeeingTwoFiles(logger);

      yield* Effect.promise(async () => {
        await box.fs.watch?.(".", ({ path }) => {
          seen.push(path);

          throw new Error(`no room for ${path}`);
        });

        await expect
          .poll(() => ({ seen, warnings }))
          .toStrictEqual({
            seen: ["./one", "./two"],
            warnings: [
              ["fs.watch callback failed", { error: "no room for ./one" }],
              ["fs.watch callback failed", { error: "no room for ./two" }],
            ],
          });
      });

      expect(log).not.toHaveBeenCalled();
    })
  );

  it.live(
    "gets the reason of an fs.watch callback whose promise rejects, and the next event does not wait for that promise",
    Effect.fnUntraced(function* getsRejectedWatchCallback() {
      const { logger, warnings } = collectWarnings();
      const seen: string[] = [];
      const box = yield* boxSeeingTwoFiles(logger);
      const sawBoth = Promise.withResolvers<boolean>();
      const watch: WatchWithPromises | undefined = box.fs.watch?.bind(box.fs);

      yield* Effect.promise(async () => {
        await watch?.(".", async ({ path }) => {
          seen.push(path);

          if (seen.length === 2) {
            sawBoth.resolve(true);
          }

          await sawBoth.promise;

          throw new Error("no room");
        });

        const warning = ["fs.watch callback failed", { error: "no room" }];

        await expect.poll(() => warnings).toStrictEqual([warning, warning]);
      });

      expect(seen).toStrictEqual(["./one", "./two"]);
    })
  );

  it.live(
    "gets a proxy that cannot probe its own server with its reason, and the console gets nothing",
    Effect.fnUntraced(function* getsAProxyThat() {
      const { logger, warnings } = collectWarnings();
      const log = yield* spyOnConsoleLog;
      const { run, runtime } = startRuntime(native.layer, logger);

      yield* Effect.promise(async () => {
        await run(attachToClosedPort);

        await runtime.dispose();
      });

      expect(warnings).toStrictEqual([
        [
          expect.stringContaining("it could not probe its own server"),
          { error: refusedConnection },
        ],
      ]);

      expect(log).not.toHaveBeenCalled();
    })
  );

  it.live(
    "can be the logger that TanStack AI gives to its adapters",
    Effect.fnUntraced(function* canBeTheLogger() {
      const { logger, warnings } = collectWarnings();

      const internal = new InternalLogger(
        { ...logger, debug: () => {}, error: () => {}, info: () => {} },
        {
          agentLoop: false,
          config: false,
          errors: true,
          middleware: false,
          output: false,
          provider: false,
          request: false,
          sandbox: false,
          tools: false,
        }
      );

      const { run, runtime } = startRuntime(native.layer, internal);

      yield* Effect.promise(async () => {
        await run(Effect.logWarning("a warning"));

        await runtime.dispose();
      });

      expect(warnings).toStrictEqual([
        [expect.stringContaining("a warning"), undefined],
      ]);
    })
  );

  it.live(
    "gets what a service logs while it starts",
    Effect.fnUntraced(function* getsWhatAServiceLogs() {
      const { logger, warnings } = collectWarnings();
      const { run, runtime } = startRuntime(loggingLayer, logger);

      yield* Effect.promise(async () => {
        await run(Effect.void);

        await runtime.dispose();
      });

      expect(warnings).toStrictEqual([["it starts", undefined]]);
    })
  );

  it.live.each([
    [
      "throws",
      (calls: string[]) => (message: string) => {
        calls.push(message);

        throw new Error("the logger failed");
      },
    ],
    [
      "rejects",
      (calls: string[]) => async (message: string) => {
        calls.push(message);

        await Promise.reject(new Error("the log service is down"));
      },
    ],
  ] as const)(
    "breaks no sandbox and no command when its warn %s",
    Effect.fnUntraced(function* breaksNoSandbox([, warnInto]) {
      const calls: string[] = [];
      const logger = { warn: warnInto(calls) };

      const provider = createProvider(
        native.name,
        loggingLayer,
        Result.getOrThrow(
          native.decodeOptions({ logger, network: { onBlocked } })
        )
      );

      const box = yield* destroyWhenScopeCloses(
        async () => await provider.create({})
      );

      yield* Effect.promise(async () => {
        await box.process.exec("curl -s http://one.test/ http://two.test/");

        await expect
          .poll(() => calls)
          .toStrictEqual([
            "it starts",
            "network.onBlocked failed",
            "network.onBlocked failed",
          ]);
      });
    })
  );

  it.live.each([
    [
      "the code",
      new Error("fetch failed", {
        cause: withoutMessage(new Error("both failed"), "ECONNREFUSED"),
      }),
      "fetch failed: ECONNREFUSED",
    ],
    ["the name", withoutMessage(new RangeError("too far")), "RangeError"],
  ] as const)(
    "gets %s of an error that has no message",
    Effect.fnUntraced(function* getsMoreThanNothing([, error, reason]) {
      const { logger, warnings } = collectWarnings();
      const { run, runtime } = startRuntime(native.layer, logger);

      yield* Effect.promise(async () => {
        await run(Effect.logWarning("it failed", Cause.fail(error)));

        await runtime.dispose();
      });

      expect(warnings).toStrictEqual([["it failed", { error: reason }]]);
    })
  );

  it.effect.prop(
    "gets each warning with the messages of all nested causes",
    [Messages.check(Schema.isMinLength(1)), Messages],
    ([message, causes]) =>
      Effect.gen(function* getsEachWarning() {
        const { logger, warnings } = collectWarnings();
        const { run, runtime } = startRuntime(native.layer, logger);
        const cause = Option.map(nestedError(causes), Cause.fail);

        yield* Effect.promise(async () => {
          await run(Effect.logWarning(...message, ...Option.toArray(cause)));

          await runtime.dispose();
        });

        expect(warnings).toStrictEqual([
          [
            message.join(" "),
            causes.length === 0 ? undefined : { error: causes.join(": ") },
          ],
        ]);
      })
  );
});
