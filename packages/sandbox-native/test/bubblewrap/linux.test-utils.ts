import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { bubblewrapSandbox } from "../../src/Bubblewrap.ts";
import type { BubblewrapSandboxOptions } from "../../src/Bubblewrap.ts";
import {
  hostWithCommands,
  processId,
  untilTestEnds,
} from "../sandbox.test-utils.ts";

export const sh = async (script: string, args: readonly string[] = []) =>
  await Effect.runPromise(
    ChildProcessSpawner.ChildProcessSpawner.pipe(
      Effect.flatMap((spawner) =>
        spawner.string(
          ChildProcess.make("/bin/sh", ["-c", script, "sh", ...args]),
          { includeStderr: true }
        )
      ),
      Effect.provide(hostWithCommands)
    )
  );

export const makeVisibleFolder = FileSystem.FileSystem.pipe(
  Effect.flatMap((fs) =>
    fs.makeTempDirectoryScoped({
      directory: "/var/tmp",
      prefix: "bubblewrap-",
    })
  )
);

export const visibleFolder = async () =>
  await untilTestEnds(
    makeVisibleFolder.pipe(
      Effect.tap((folder) =>
        Effect.addFinalizer(() =>
          Effect.promise(
            async () =>
              await sh(
                'sudo -n chown -hR "$(id -u)" "$1"; chmod -R u+rwX "$1"',
                [folder]
              )
          )
        )
      )
    )
  );

export const sandboxOf = async (options: BubblewrapSandboxOptions = {}) =>
  await untilTestEnds(
    Effect.acquireRelease(
      Effect.promise(async () => await bubblewrapSandbox(options).create({})),
      (box) =>
        Effect.promise(async () => {
          await box.destroy();
        })
    )
  );

const listener = `
  use IO::Select; use IO::Socket::UNIX; use POSIX ();
  $| = 1; umask 0; $SIG{PIPE} = "IGNORE";
  my @open = map { IO::Socket::UNIX->new(Local => $_, Listen => 9) or die "$_: $!" } @ARGV;
  if (my $pid = fork) { print $pid; POSIX::_exit(0) }
  POSIX::setsid(); open STDOUT, ">", "/dev/null"; open STDERR, ">", "/dev/null";
  my $all = IO::Select->new(@open);
  while (1) { for ($all->can_read) { my $client = $_->accept or next; print $client "host" } }
`;

const client =
  'use IO::Socket::UNIX; print map { my $socket = IO::Socket::UNIX->new(Peer => $_); $socket ? <$socket> : "$!\\n" } @ARGV';

export const connectTo = (sockets: readonly string[]) =>
  `perl -e '${client}' ${sockets.join(" ")}`;

export const listenOn = async (
  sockets: readonly string[],
  { as = "", from = "/" } = {}
) => {
  await untilTestEnds(
    Effect.acquireRelease(
      Effect.promise(async () =>
        processId(
          await sh(
            `cd "$1" && ${as} perl -e '${listener}' ${sockets.join(" ")}`,
            [from]
          )
        )
      ),
      (pid) => Effect.promise(async () => await sh(`sudo -n kill ${pid}`))
    )
  );

  return async () =>
    await sh(`cd "$1" && sudo -n ${connectTo(sockets)}`, [from]);
};
