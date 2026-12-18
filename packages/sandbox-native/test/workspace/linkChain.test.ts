import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";

import { linkLimit } from "../../src/workspace/disk.ts";
import { isLinux, nativeSandbox } from "../platform.test-utils.ts";
import type { NativeSandboxOptions } from "../platform.test-utils.ts";
import { chainOfLinks, hostWithCommands } from "../sandbox.test-utils.ts";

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
print "ready\n";
for (my $n = 0; ; $n++) {
  syscall($mount + 0, $none, $dir, $none, $bind | $remount | ($n & $readOnly), 0) == 0 or die "remount: $!";
  for (1 .. 3000) {}
}`;

const whileRemounting = Effect.gen(function* churnMounts() {
  const fs = yield* FileSystem.FileSystem;
  const folder = yield* fs.makeTempDirectoryScoped({ prefix: "mounts-" });

  const loop = yield* inOwnNamespaces([
    "/usr/bin/perl",
    "-e",
    remountLoop,
    folder,
    String(mountNumber),
  ]);

  yield* Stream.runHead(Stream.splitLines(Stream.decodeText(loop.stdout)));
});

const chainDir = Effect.gen(function* dirThroughLinks() {
  const fs = yield* FileSystem.FileSystem;
  const world = yield* fs.makeTempDirectoryScoped({ prefix: "chain-" });

  yield* fs.makeDirectory(`${world}/project`);

  yield* chainOfLinks(`${world}/project`, `${world}/dir`, linkLimit);

  return `${world}/dir`;
});

const creates = 4;

const failedCreates = (options: (dir: string) => NativeSandboxOptions) =>
  Effect.gen(function* createWhileRemounting() {
    const dir = yield* chainDir;
    const provider = nativeSandbox(options(dir));

    yield* whileRemounting;

    const exits = yield* Effect.forEach(
      Arr.range(1, creates),
      () =>
        Effect.exit(
          Effect.tryPromise(async () => {
            const box = await provider.create({});

            await box.destroy();
          })
        ),
      { concurrency: creates }
    );

    return exits.filter(Exit.isFailure).map(String);
  }).pipe(Effect.scoped, Effect.provide(hostWithCommands));

describe.skipIf(!canMount)(
  "a path that leads through as many links as the provider follows, while another process mounts often, so that Linux before 3b70f8e60547 counts the links of a restarted lookup twice",
  () => {
    it("lets create() work in it as dir", async () => {
      await expect(
        Effect.runPromise(failedCreates((dir) => ({ dir })))
      ).resolves.toStrictEqual([]);
    });

    it("lets create() grant it as a filesystem.allowWrite entry", async () => {
      await expect(
        Effect.runPromise(
          failedCreates((dir) => ({ filesystem: { allowWrite: [dir] } }))
        )
      ).resolves.toStrictEqual([]);
    });
  }
);
