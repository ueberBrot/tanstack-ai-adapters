import { beforeAll, describe, expect, it } from "@effect/vitest";
import type { SandboxCreateInput, SandboxHandle } from "@tanstack/ai-sandbox";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";

import type { BlockedRequest } from "../../../src/net/BlockedRequest.ts";
import { hosts } from "../../../src/net/policy/Hosts.ts";
import { quote } from "../../native.test-utils.ts";
import {
  isLinux,
  isSupported,
  native,
  nativeSandbox,
} from "../../platform.test-utils.ts";
import type { NativeSandboxOptions } from "../../platform.test-utils.ts";
import {
  destroyAll,
  destroyWhenScopeCloses,
  hostWithCommands,
  plainHttpUrl,
  recordOf,
  sandboxResolving,
  spyOnConsoleLog,
  startUpstream,
  withHostFileSystem,
} from "../../sandbox.test-utils.ts";

type Upstream = Effect.Success<ReturnType<typeof startUpstream>>;

const modelHosts = [...hosts.claudeCode, ...hosts.codex, ...hosts.grokBuild];

const local = Object.fromEntries(
  ["listed.test", ...modelHosts].map((name) => [name, ["127.0.0.1"]])
);

const provider = (options: NativeSandboxOptions = {}) =>
  sandboxResolving(local, {
    network: { allow: ["127.0.0.1"] },
    ...options,
  });

const RecordJson = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.Unknown)
);

const rewriteRecord = (id: string, record: typeof RecordJson.Type) =>
  ChildProcessSpawner.ChildProcessSpawner.pipe(
    Effect.flatMap((spawner) =>
      spawner.exitCode(
        ChildProcess.make("/bin/sh", [
          "-c",
          native.writeRecord(quote(id), JSON.stringify(record)),
        ])
      )
    ),
    Effect.provide(hostWithCommands)
  );

const readBlocked = "curl -s http://tanstack-sandbox.internal/blocked";

const nothingBlocked =
  "The network rules of this sandbox blocked no request.\n";

const blockedLine = (host: string, port: number) =>
  `${host}:${port} was blocked: ${host} is not on the allow-list\n`;

const call = (box: SandboxHandle, host: string, port: number) => ({
  reason: `${host} is not on the allow-list`,
  sandboxId: box.id,
  host,
  port,
});

const emptyFolder = Effect.fnUntraced(function* emptyFolder() {
  return yield* withHostFileSystem(
    Effect.gen(function* makeFolder() {
      const fs = yield* FileSystem.FileSystem;

      return yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "seatbelt-network-" })
      );
    })
  );
});

const whileOpen = async <A>(
  box: SandboxHandle,
  body: (box: SandboxHandle) => Promise<A>
) => {
  try {
    return await body(box);
  } finally {
    await box.destroy();
  }
};

describe.skipIf(!isSupported)("the network of a sandbox", () => {
  let upstream: Upstream;

  beforeAll(
    Effect.fnUntraced(function* setUp() {
      upstream = yield* startUpstream("127.0.0.1", "");
    })
  );

  const reached = async (box: SandboxHandle) => {
    const statuses = modelHosts.map((host) => {
      const url = plainHttpUrl(`${host}:${upstream.port}`);

      return `[ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 ${url})" = 200 ] && echo ${host}`;
    });

    const { stdout } = await box.process.exec(statuses.join("; "));

    return stdout.split("\n").filter(Boolean);
  };

  it.live.each([
    { adapterName: "claude-code", open: hosts.claudeCode },
    { adapterName: "codex", open: hosts.codex },
    { adapterName: "grok-build", open: hosts.grokBuild },
    { adapterName: "opencode", open: [] },
    { adapterName: "toString", open: [] },
  ])(
    "opens to a sandbox of $adapterName its own model hosts and no others, also after resume() in a new provider",
    Effect.fnUntraced(function* opensToASandbox({ adapterName, open }) {
      const options = { baseDir: yield* emptyFolder(), removeOnDestroy: false };

      const box = yield* Effect.promise(
        async () => await provider(options).create({ adapterName })
      );

      const first = yield* Effect.promise(
        async () => await whileOpen(box, reached)
      );

      const resumed = yield* Effect.promise(
        async () => await provider(options).resume({ id: box.id })
      );

      const second =
        resumed === null
          ? null
          : yield* Effect.promise(
              async () => await whileOpen(resumed, reached)
            );

      expect({ first, second }).toStrictEqual({ first: open, second: open });
    })
  );

  it.each([
    { input: {}, name: "without an adapter" },
    {
      input: {
        adapterName: "claude-code",
        policy: { capabilities: { network: "deny" } },
      },
      name: "whose policy denies network",
    },
  ] satisfies { input: SandboxCreateInput; name: string }[])(
    "opens no model host to a sandbox $name",
    async ({ input }) => {
      const box = await provider().create(input);

      await expect(whileOpen(box, reached)).resolves.toStrictEqual([]);
    }
  );

  it.live.each([
    { before: { allow: ["listed.test"] }, after: { allow: "all" } },
    { before: { allow: "all" }, after: { allow: ["listed.test"] } },
    { before: { allow: ["listed.test"] }, after: { allow: ["other.test"] } },
    { before: {}, after: { allowLocalBinding: true } },
  ] as const)(
    "refuses resume when network changes from $before to $after and keeps the original grant",
    Effect.fnUntraced(function* incompatible({ before, after }) {
      const baseDir = yield* emptyFolder();
      const creator = nativeSandbox({ baseDir, network: before });
      const other = nativeSandbox({ baseDir, network: after });
      const original = nativeSandbox({ baseDir, network: before });

      const { id } = yield* destroyWhenScopeCloses(
        async () => await creator.create({})
      );

      expect(
        yield* destroyWhenScopeCloses(async () => await other.resume({ id }))
      ).toBeNull();

      expect(
        yield* destroyWhenScopeCloses(async () => await original.resume({ id }))
      ).not.toBeNull();
    })
  );

  it.live.skipIf(isLinux)(
    "refuses to add trustd on resume but still destroys the sandbox by id",
    Effect.fnUntraced(function* trustd() {
      const baseDir = yield* emptyFolder();
      const later = nativeSandbox({ baseDir, trustd: true });

      const { id } = yield* destroyWhenScopeCloses(
        async () => await nativeSandbox({ baseDir }).create({})
      );

      expect(
        yield* Effect.promise(async () => await later.resume({ id }))
      ).toBeNull();

      yield* Effect.promise(async () => {
        await later.destroy({ id });
      });

      expect(
        yield* withHostFileSystem(
          FileSystem.FileSystem.use((fs) => fs.exists(id))
        )
      ).toBeFalsy();
    })
  );

  it.live(
    "resumes equivalent lists regardless of spelling, order and duplicates",
    Effect.fnUntraced(function* equivalent() {
      const baseDir = yield* emptyFolder();

      const creator = nativeSandbox({
        baseDir,
        network: { allow: ["*.TEST.", "127.0.0.1", "*.test"] },
      });

      const later = nativeSandbox({
        baseDir,
        network: { allow: ["[::ffff:127.0.0.1]", "*.test"] },
      });

      const { id } = yield* destroyWhenScopeCloses(
        async () => await creator.create({})
      );

      expect(
        yield* destroyWhenScopeCloses(async () => await later.resume({ id }))
      ).not.toBeNull();
    })
  );

  it.live.each([true, false])(
    "only resumes an older record without a grant when offline and can still destroy it (offline %s)",
    Effect.fnUntraced(function* older(offline) {
      const baseDir = yield* emptyFolder();

      const box = yield* destroyWhenScopeCloses(
        async () =>
          await nativeSandbox({ baseDir }).create(
            offline ? { policy: { capabilities: { network: "deny" } } } : {}
          )
      );

      const { networkGrant, ...earlier } = Schema.decodeUnknownSync(RecordJson)(
        yield* recordOf(box.id)
      );

      expect(yield* rewriteRecord(box.id, earlier)).toBe(0);

      const later = nativeSandbox({ baseDir, network: { allow: "all" } });

      const resumed = yield* Effect.promise(
        async () => await later.resume({ id: box.id })
      );

      yield* Effect.promise(async () => {
        await later.destroy({ id: box.id });
      });

      expect(resumed !== null).toBe(offline);

      expect(
        yield* withHostFileSystem(
          FileSystem.FileSystem.use((fs) => fs.exists(box.id))
        )
      ).toBeFalsy();
    })
  );

  it.live(
    "opens a record with a network grant and no adapter, but none with a field that it does not know",
    Effect.fnUntraced(function* opensARecordThat() {
      const options = { baseDir: yield* emptyFolder(), removeOnDestroy: false };

      const box = yield* Effect.promise(
        async () => await provider(options).create({ adapterName: "codex" })
      );

      yield* Effect.promise(async () => {
        await box.destroy();
      });

      const { adapter, ...earlier } = Schema.decodeUnknownSync(RecordJson)(
        yield* recordOf(box.id)
      );

      yield* rewriteRecord(box.id, { ...earlier, unknown: true });

      const refused = yield* Effect.promise(
        async () => await provider(options).resume({ id: box.id })
      );

      expect(refused).toBeNull();

      expect(yield* rewriteRecord(box.id, earlier)).toBe(0);

      const resumed = yield* Effect.promise(
        async () => await provider(options).resume({ id: box.id })
      );

      expect(adapter).toBe("codex");
      expect(resumed).not.toBeNull();

      expect(
        resumed === null
          ? null
          : yield* Effect.promise(async () => await whileOpen(resumed, reached))
      ).toStrictEqual([]);
    })
  );

  it.live(
    "with allow all reaches no local address, by number, by name or past a listed one, and says so",
    Effect.fnUntraced(function* withAllowAllReaches() {
      const seen = yield* upstream.seen;

      const box = yield* Effect.promise(
        async () =>
          await sandboxResolving(local, {
            network: { allow: "all" },
          }).create({})
      );

      const urls = ["127.0.0.1", "[::ffff:127.0.0.1]", "listed.test"].map(
        (host) => plainHttpUrl(`${host}:${upstream.port}`)
      );

      const { stdout } = yield* Effect.promise(
        async () =>
          await whileOpen(
            box,
            async ({ process }) =>
              await process.exec(
                `curl -g -s ${urls.map(quote).join(" ")}; ${readBlocked}`
              )
          )
      );

      expect(stdout.split("\n").filter(Boolean)).toStrictEqual([
        "Blocked by the sandbox network policy: 127.0.0.1 is not a public address",
        "Blocked by the sandbox network policy: 127.0.0.1 is not a public address",
        "Blocked by the sandbox network policy: listed.test resolves to 127.0.0.1, which is not a public address",
        `127.0.0.1:${upstream.port} was blocked: 127.0.0.1 is not a public address`,
        `listed.test:${upstream.port} was blocked: listed.test resolves to 127.0.0.1, which is not a public address`,
      ]);

      expect(yield* upstream.seen).toBe(seen);
    })
  );

  it.live(
    "tells a command which hosts of its own sandbox were blocked, and tells the app through onBlocked, whose failure only logs a warning",
    Effect.fnUntraced(function* tellsACommandWhich() {
      const calls: BlockedRequest[] = [];

      const throwing = nativeSandbox({
        network: {
          onBlocked: (blocked) => {
            calls.push(blocked);

            throw new Error("thrown by the app");
          },
        },
      });

      const rejecting = nativeSandbox({
        network: {
          onBlocked: async (blocked) => {
            calls.push(blocked);

            await Promise.reject(new Error("rejected by the app"));
          },
        },
      });

      const hanging = nativeSandbox({
        network: {
          onBlocked: async (blocked) => {
            calls.push(blocked);

            await Promise.race<never>([]);
          },
        },
      });

      const log = yield* spyOnConsoleLog;

      const boxes = yield* Effect.acquireRelease(
        Effect.promise(
          async () =>
            await Promise.all([
              throwing.create({}),
              throwing.create({}),
              rejecting.create({}),
              hanging.create({}),
            ])
        ),
        destroyAll
      );

      const [first, second, third, fourth] = boxes;

      const { exitCode } = yield* Effect.promise(
        async () =>
          await first.process.exec(
            "curl -s https://one.test/; curl -s http://two.test/; curl -s https://one.test/"
          )
      );

      const ownList = yield* Effect.promise(
        async () => await first.process.exec(readBlocked)
      );

      const otherList = yield* Effect.promise(
        async () => await second.process.exec(readBlocked)
      );

      yield* Effect.promise(async () => {
        await third.process.exec("curl -s https://three.test:8443/");
      });

      const answer = yield* Effect.promise(
        async () => await fourth.process.exec("curl -s http://four.test/")
      );

      expect(exitCode).not.toBe(0);

      expect(ownList.stdout).toBe(
        `${blockedLine("two.test", 80)}${blockedLine("one.test", 443)}`
      );

      expect(otherList.stdout).toBe(nothingBlocked);

      expect(calls).toStrictEqual([
        call(first, "one.test", 443),
        call(first, "two.test", 80),
        call(first, "one.test", 443),
        call(third, "three.test", 8443),
        call(fourth, "four.test", 80),
      ]);

      expect(answer.stdout).toContain(
        "Blocked by the sandbox network policy: four.test"
      );

      yield* Effect.promise(async () => {
        await expect
          .poll(() => log.mock.calls.flat().map(String).join("\n"))
          .toMatch(
            /onBlocked failed[\s\S]*thrown by the app[\s\S]*onBlocked failed[\s\S]*rejected by the app/u
          );
      });
    })
  );
});
