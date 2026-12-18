import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";
import { createCoverageTracker, createTrace } from "vitest-spock";
import { runSpockTrace } from "vitest-spock/node";

import { linkLimit } from "../../src/workspace/disk.ts";
import { pathOnDisk } from "../../src/workspace/links.ts";
import { isLinux, nativeSandbox } from "../platform.test-utils.ts";
import type { NativeSandboxOptions } from "../platform.test-utils.ts";
import {
  chainOfLinks,
  hostWithCommands,
  onHost,
} from "../sandbox.test-utils.ts";

const spec = "spec/sandbox_native/allow_write.spock";

const repository = onHost(
  Effect.gen(function* repositoryRoot() {
    const path = yield* Path.Path;

    return path.resolve(
      yield* path.fromFileUrl(new URL("../../../..", import.meta.url))
    );
  })
);

const isCi =
  Effect.runSync(Config.String("CI").pipe(Config.withDefault(""))) !== "";

const mountCall: Partial<Record<NodeJS.Architecture, number>> = {
  arm64: 40,
  x64: 165,
};

const mountNumber = mountCall[process.arch];

const inOwnNamespaces = (command: readonly string[]) =>
  ChildProcess.make(
    "unshare",
    ["--user", "--map-root-user", "--mount", ...command],
    { stdin: "ignore" }
  );

const canMount =
  isLinux &&
  mountNumber !== undefined &&
  (await Effect.runPromise(
    ChildProcessSpawner.ChildProcessSpawner.pipe(
      Effect.flatMap((spawner) => spawner.exitCode(inOwnNamespaces(["true"]))),
      Effect.map((code) => code === 0),
      Effect.orElseSucceed(() => false),
      Effect.provide(hostWithCommands)
    )
  ));

const remountLoop = `
my ($dir, $mount) = @ARGV;
my ($none, $tmpfs) = ("none", "tmpfs");
my ($readOnly, $remount, $bind) = (1, 32, 4096);
syscall($mount + 0, $none, $dir, $tmpfs, 0, 0) == 0 or die "mount: $!";
$| = 1;
print "ready\\n";
for (my $n = 0; ; $n++) {
  syscall($mount + 0, $none, $dir, $none, $bind | $remount | ($n & $readOnly), 0) == 0 or die "remount: $!";
  for (1 .. 3000) {}
}`;

const whileRemounting = <A, E, R>(during: Effect.Effect<A, E, R>) =>
  Effect.gen(function* churnMounts() {
    const fs = yield* FileSystem.FileSystem;
    const folder = yield* fs.makeTempDirectoryScoped({ prefix: "mounts-" });

    const loop = yield* inOwnNamespaces([
      "/usr/bin/perl",
      "-e",
      remountLoop,
      folder,
      String(mountNumber),
    ]);

    const first = yield* Stream.runHead(
      Stream.splitLines(Stream.decodeText(loop.stdout))
    );

    const result = yield* during;

    return {
      result,
      first: Option.getOrElse(first, () => ""),
      stillRemounting: yield* loop.isRunning,
    };
  });

const chainIn = Effect.fnUntraced(function* chainOfLinksIn(world: string) {
  const fs = yield* FileSystem.FileSystem;

  yield* fs.makeDirectory(`${world}/project`);

  yield* chainOfLinks(`${world}/project`, `${world}/dir`, linkLimit);

  return `${world}/dir`;
});

const tempWorld = Effect.gen(function* realTempFolder() {
  const fs = yield* FileSystem.FileSystem;

  return yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "chain-" })
  );
});

const canaryTries = 5000;

const firstLoop = Effect.fnUntraced(function* statUntilLoop(chain: string) {
  const fs = yield* FileSystem.FileSystem;

  for (let tried = 1; tried <= canaryTries; tried += 1) {
    const exit = yield* Effect.exit(fs.stat(chain));

    if (
      Exit.findErrorOption(exit).pipe(
        Option.exists(({ reason }) => Predicate.isTagged(reason, "BadResource"))
      )
    ) {
      return Option.some(tried);
    }
  }

  return Option.none<number>();
});

const creates = 4;

const failedCreates = (options: (dir: string) => NativeSandboxOptions) =>
  Effect.gen(function* createWhileRemounting() {
    const dir = yield* chainIn(yield* tempWorld);
    const provider = nativeSandbox(options(dir));

    return yield* whileRemounting(
      Effect.forEach(
        Arr.range(1, creates),
        () =>
          Effect.exit(
            Effect.tryPromise(async () => {
              const box = await provider.create({});

              await box.destroy();
            })
          ),
        { concurrency: creates }
      ).pipe(Effect.map((exits) => exits.filter(Exit.isFailure).map(String)))
    );
  }).pipe(Effect.scoped, Effect.provide(hostWithCommands));

const syscallsOf = (world: string) => {
  const linksBehind = new Map([
    ["dir", linkLimit],
    ...Arr.makeBy(
      linkLimit - 1,
      (index) => [`dir${index}`, index + 1] as const
    ),
  ]);

  const crossed = (path: string, followsLast: boolean) => {
    if (!path.startsWith(`${world}/`)) {
      return 0;
    }

    const [name = "", ...rest] = path.slice(world.length + 1).split("/");

    return rest.length > 0 || followsLast ? (linksBehind.get(name) ?? 0) : 0;
  };

  const counts: number[] = [];

  const counted =
    (followsLast: boolean, reads: number) =>
    <A, E, R>(path: string, call: Effect.Effect<A, E, R>) =>
      Effect.sync(() => counts.push(crossed(path, followsLast) + reads)).pipe(
        Effect.andThen(call)
      );

  return {
    counts,
    fileSystem: (fs: FileSystem.FileSystem) =>
      ({
        ...fs,
        access: (path, options) =>
          counted(true, 0)(path, fs.access(path, options)),
        exists: (path) => counted(true, 0)(path, fs.exists(path)),
        lstat: (path) => counted(false, 0)(path, fs.lstat(path)),
        readLink: (path) => counted(false, 1)(path, fs.readLink(path)),
        realPath: (path) => counted(true, 0)(path, fs.realPath(path)),
        stat: (path) => counted(true, 0)(path, fs.stat(path)),
      }) satisfies FileSystem.FileSystem,
  };
};

describe("a path that leads through as many links as the provider follows", () => {
  it.live(
    "is found by pathOnDisk with at most one link in each system call, as the model link_steps of spec/sandbox_native/allow_write.spock says",
    Effect.fnUntraced(function* isFoundByPathondisk() {
      const { counts, reached, world } = yield* Effect.gen(
        function* followOneByOne() {
          const fs = yield* FileSystem.FileSystem;
          const at = yield* tempWorld;
          const chain = yield* chainIn(at);
          const calls = syscallsOf(at);

          return {
            counts: calls.counts,
            reached: yield* pathOnDisk(chain).pipe(
              Effect.provideService(FileSystem.FileSystem, calls.fileSystem(fs))
            ),
            world: at,
          };
        }
      ).pipe(Effect.scoped, Effect.provide(hostWithCommands));

      const trace = createTrace({
        call_start: 0,
        counted: 0,
        followed: 0,
        restarted: false,
        walk: "Walking",
      });

      let followed = 0;

      for (const count of counts.filter((links) => links > 0)) {
        for (let link = 1; link <= count; link += 1) {
          trace.step("cross", { counted: link, followed: followed + link });
        }

        followed += count;

        trace.step("end_call", {
          followed,
          call_start: followed,
          counted: 0,
          walk: followed === linkLimit ? "Reached" : "Walking",
        });
      }

      const rootDir = yield* repository;

      const report = yield* Effect.promise(
        async () =>
          await runSpockTrace(
            {
              model: "link_steps",
              ndjson: trace.toNdjson(),
              spec,
            },
            { rootDir }
          )
      );

      expect(report.outcome).toStrictEqual({ kind: "matches" });

      expect(reached).toBe(`${world}/project`);

      const coverage = createCoverageTracker();

      coverage.record(report, trace.lines());

      coverage.assertCoverage({
        requireActions: ["ChainLookup::cross", "ChainLookup::end_call"],
      });
    })
  );
});

describe.skipIf(!isLinux || !(canMount || isCi))(
  "a path that leads through as many links as the provider follows, while another process mounts often, so that Linux before 3b70f8e60547 counts the links of a restarted lookup twice",
  () => {
    it("has a loop of mounts in a user namespace of its own, as CI must", () => {
      expect(canMount).toBeTruthy();
    });

    it.live(
      "makes Linux before 3b70f8e60547 fail a stat through the whole chain with ELOOP",
      Effect.fnUntraced(function* makesLinuxBeforeB70f8e60547({ skip }) {
        const { first, result, stillRemounting } = yield* Effect.gen(
          function* canary() {
            const chain = yield* chainIn(yield* tempWorld);

            return yield* whileRemounting(firstLoop(chain));
          }
        ).pipe(Effect.scoped, Effect.provide(hostWithCommands));

        expect([first, stillRemounting]).toStrictEqual(["ready", true]);

        if (Option.isNone(result)) {
          skip(
            `no stat through ${linkLimit} links failed with ELOOP in ${canaryTries} tries while another process remounted: this kernel counts the links of a restarted lookup once, as since 3b70f8e60547, or the temp folder's file system follows links without RCU`
          );
        }
      })
    );

    it.live(
      "lets create() work in it as dir, as the model link_chain of spec/sandbox_native/allow_write.spock says",
      Effect.fnUntraced(function* letsCreateWorkIn() {
        const { first, result, stillRemounting } = yield* failedCreates(
          (dir) => ({ dir })
        );

        const trace = createTrace({
          call_start: 0,
          counted: 0,
          followed: 0,
          restarted: false,
          walk: "Walking",
        });

        trace.saw({ walk: result.length === 0 ? "Reached" : "Looped" });

        const rootDir = yield* repository;

        const report = yield* Effect.promise(
          async () =>
            await runSpockTrace(
              { model: "link_chain", ndjson: trace.toNdjson(), spec },
              { rootDir }
            )
        );

        expect({ first, result, stillRemounting }).toStrictEqual({
          first: "ready",
          result: [],
          stillRemounting: true,
        });

        expect(report.outcome).toStrictEqual({ kind: "matches" });
      })
    );

    it.live(
      "lets create() grant it as a filesystem.allowWrite entry",
      Effect.fnUntraced(function* letsCreateGrantIt() {
        expect(
          yield* failedCreates((dir) => ({ filesystem: { allowWrite: [dir] } }))
        ).toStrictEqual({
          first: "ready",
          result: [],
          stillRemounting: true,
        });
      })
    );
  }
);
