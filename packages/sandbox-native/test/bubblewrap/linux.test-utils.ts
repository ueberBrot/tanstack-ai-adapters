import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { identity } from "effect/Function";
import * as Layer from "effect/Layer";
import * as UserDirectories from "effect/persistence/UserDirectories";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Result from "effect/Result";

import { bubblewrapSandbox } from "../../src/Bubblewrap.ts";
import type { BubblewrapSandboxOptions } from "../../src/Bubblewrap.ts";
import { decodeOptions } from "../../src/bubblewrap/options.ts";
import { layer, name } from "../../src/bubblewrap/platform.ts";
import { createProvider } from "../../src/sandbox/provider.ts";
import {
  hostWithCommands,
  processId,
  withHostFileSystem,
} from "../sandbox.test-utils.ts";

export const sh = (script: string, args: readonly string[] = []) =>
  ChildProcessSpawner.ChildProcessSpawner.pipe(
    Effect.flatMap((spawner) =>
      spawner.string(
        ChildProcess.make("/bin/sh", ["-c", script, "sh", ...args]),
        { includeStderr: true }
      )
    ),
    Effect.provide(hostWithCommands)
  );

export const outcomeOf = <A>(call: () => Promise<A>) =>
  Effect.tryPromise({ catch: String, try: call }).pipe(
    Effect.match({ onFailure: identity, onSuccess: () => "done" })
  );

export const stdoutOf = (call: () => Promise<{ readonly stdout: string }>) =>
  Effect.tryPromise({ catch: String, try: call }).pipe(
    Effect.match({ onFailure: identity, onSuccess: ({ stdout }) => stdout })
  );

export const mountAgain = (from: string, at: string) =>
  Effect.acquireRelease(
    sh('mkdir -p "$2" && sudo -n mount --bind "$1" "$2"', [from, at]),
    () => sh('sudo -n umount "$1"', [at]).pipe(Effect.orDie)
  );

export const createVisibleFolder = FileSystem.FileSystem.pipe(
  Effect.flatMap((fs) =>
    fs.makeTempDirectoryScoped({
      directory: "/var/tmp",
      prefix: "bubblewrap-",
    })
  )
);

export const visibleFolder = withHostFileSystem(
  createVisibleFolder.pipe(
    Effect.tap((folder) =>
      Effect.addFinalizer(() =>
        sh('sudo -n chown -hR "$(id -u)" "$1"; chmod -R u+rwX "$1"', [
          folder,
        ]).pipe(Effect.orDie)
      )
    )
  )
);

export const sandboxOf = (options: BubblewrapSandboxOptions = {}) =>
  Effect.acquireRelease(
    Effect.promise(async () => await bubblewrapSandbox(options).create({})),
    (box) =>
      Effect.promise(async () => {
        await box.destroy();
      })
  );

const directoriesIn = (state: string) =>
  Layer.effect(
    UserDirectories.UserDirectories,
    UserDirectories.UserDirectories.useSync((directories) => ({
      ...directories,
      state: (app: string) => Effect.succeed(`${state}/${app}`),
    }))
  ).pipe(Layer.provide(UserDirectories.layer));

export const providerIn = (
  state: string,
  options: BubblewrapSandboxOptions = {}
) =>
  createProvider(
    name,
    layer.pipe(Layer.provide(directoriesIn(state))),
    Result.getOrThrow(decodeOptions(options))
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

export const listenOn = Effect.fnUntraced(function* listenOn(
  sockets: readonly string[],
  { as = "", from = "/" } = {}
) {
  yield* Effect.acquireRelease(
    sh(`cd "$1" && ${as} perl -e '${listener}' ${sockets.join(" ")}`, [
      from,
    ]).pipe(Effect.map(processId), Effect.orDie),
    (pid) => sh(`sudo -n kill ${pid}`).pipe(Effect.orDie)
  );

  return sh(`cd "$1" && sudo -n ${connectTo(sockets)}`, [from]);
});
