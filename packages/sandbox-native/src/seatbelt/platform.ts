import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { Listeners } from "../net/listener.ts";
import { publishedPorts, reservedPorts } from "../net/reservedPorts.ts";
import { Platform } from "../platform/platform.ts";
import type { Launch, Surroundings } from "../platform/platform.ts";
import { RulesRefused } from "../platform/rules.ts";
import { missingSandboxExec, sandboxExec } from "./availability.ts";
import {
  certificateVariables,
  fileProfile,
  seatbeltProfile,
} from "./profile.ts";
import { readRecord, writeRecord } from "./record.ts";

export const name = "seatbelt";

export const underProfile =
  (profile: string) => (command: readonly string[], options: Surroundings) =>
    Effect.succeed<Launch>({
      argv: [sandboxExec, "-p", profile, ...command],
      options,
    });

const catOver = (handle: string, flags: string) => `use Fcntl;
sub check { die "not a regular file\\n" if -e $_[0] && !-f _ && !-d _ }
sysopen ${handle}, $ARGV[0], ${flags} | O_NONBLOCK or do {
  my $reason = $!;
  check($ARGV[0]);
  die "$reason\\n";
};
check(*${handle});
exec "cat" or die "$!\\n"`;

const readProgram = catOver("STDIN", "O_RDONLY");

const writeProgram = `-d $ARGV[1] or system("mkdir", "-p", "--", $ARGV[1]) and exit 1;
${catOver("STDOUT", "O_WRONLY | O_CREAT | O_TRUNC")}`;

const freeEntriesWithoutStat =
  'for at in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$at" ] || [ -L "$at" ] || case $at in "$1/*" | "$1/.[!.]*" | "$1/..?*") ;; *) chmod -hN "$at" || chmod -N "$at" ;; esac; done';

const unlockScript = (keepsFlags: boolean) => {
  const locked = keepsFlags ? "-acl" : "-acl -o -flags +uchg,uappnd";

  const clearFlags = keepsFlags
    ? ""
    : "-execdir chflags -h nouchg,nouappnd {} +";

  const freeFolder = [
    ...(keepsFlags ? [] : ['chflags nouchg,nouappnd "$1"']),
    'chmod -N "$1"',
    'chmod u+rwx "$1"',
    freeEntriesWithoutStat,
  ].join("; ");

  const lockedFolder = String.raw`-type d \( ${locked} -o ! -perm -u=rwx \)`;
  const lockedFile = String.raw`! -type d -links 1 \( ${locked} \)`;
  const freeFile = String.raw`${clearFlags} \( -type l -execdir chmod -h u+rw {} + -execdir chmod -hN {} + -o -execdir chmod -N {} + \)`;

  return [
    `free='${freeFolder}'`,
    `look='${freeEntriesWithoutStat}'`,
    'for at; do [ -L "$at" ] || { [ -r "$at" ] && [ -x "$at" ]; } || /bin/sh -c "$free" sh "$at"; done',
    String.raw`freeAll() { find "$@" \( ${lockedFolder} \( -depth 0 -exec /bin/sh -c "$free" sh {} ';' -o -execdir /bin/sh -c "$free" sh {} ';' \) -o ${lockedFile} ${freeFile} \); }`,
    `freeAll "$@" || { find "$@" -type d -execdir /bin/sh -c "$look" sh {} ';'; freeAll "$@"; }`,
  ].join("; ");
};

const publish = Effect.fnUntraced(function* publishPorts(
  ports: readonly number[]
) {
  const taken = ports.filter((port) => reservedPorts.has(port));

  if (taken.length > 0) {
    return yield* new RulesRefused({
      message: `seatbelt: port ${taken.join(", ")} of publishPorts belongs to the proxy or a tool bridge of another sandbox at the moment. Publish another port`,
    });
  }

  for (const port of ports) {
    publishedPorts.add(port);
  }

  return { hostPortOf: Effect.succeed<number>, socket: Option.none() };
});

export const layer = Layer.effect(
  Platform,
  Effect.gen(function* seatbeltPlatform() {
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const withSpawner = Effect.provideService(
      ChildProcessSpawner.ChildProcessSpawner,
      spawner
    );

    return Platform.of({
      birthTimeMovesBack: true,
      canStartAgain: () => false,
      check: fs
        .access(sandboxExec, { ok: true })
        .pipe(Effect.mapError(missingSandboxExec)),
      command: (rules) => {
        const launchOf = underProfile(seatbeltProfile(rules));

        return (command, options) =>
          launchOf(["/bin/sh", "-c", command], options);
      },
      fileCommand: (rules) => underProfile(fileProfile(rules)),
      fileTools: {
        copy: {
          command: "cp -cRpP",
          modeOf: "stat -f %Mp%Lp",
          tidy: String.raw`find "$@" -acl \( -type d -exec chmod -N {} ';' -o -exec chmod -hN {} + \); chflags -R nouchg,nouappnd "$@"`,
        },
        mkdir: (path) => ["mkdir", "-p", "--", path],
        read: (path) => ["perl", "-e", readProgram, "--", path],
        rename: (from, to) => [
          "perl",
          "-e",
          'rename $ARGV[0], $ARGV[1] or die "$!\\n"',
          "--",
          from,
          to,
        ],
        stat: ["stat", "-f", "0o%p %z", "--"],
        unlock: unlockScript,
        write: (path, parent) => [
          "perl",
          "-e",
          writeProgram,
          "--",
          path,
          parent,
        ],
      },
      groupOf: () => Effect.succeedNone,
      ignoresCase: true,
      listener: Effect.succeed(Listeners.Tcp()),
      prepare: () => Effect.void,
      record: {
        isInFolder: true,
        read: (root) => withSpawner(readRecord(root)),
        remove: () => Effect.void,
        write: (record) => withSpawner(writeRecord(record)),
      },
      stateFolders: Effect.succeed([]),
      refusesLinks: false,
      variables: certificateVariables,
      watch: (root, { onReady }) =>
        fs.watch(root, { recursive: true, onReady }),
      name,
      publish,
    });
  })
);
