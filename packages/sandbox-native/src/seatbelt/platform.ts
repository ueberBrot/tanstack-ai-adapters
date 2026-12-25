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

const freeProgram = `my ($setattrlist, $noFollow, $noFollowAny) = (221, 0x1, 0x801);
my $flags = [0x40000, pack "L", 0];
my $accessRules = [0x400000, pack "l L L x32 l L", 8, 44, 0x12cc16d, -1, 0];
my @locks = shift eq "keep-flags" ? $accessRules : ($flags, $accessRules);
sub unlock {
  my ($at, $options) = @_;
  for (@locks) {
    my ($attribute, $none) = @$_;
    syscall $setattrlist, $at, pack("S2 L5", 5, 0, $attribute), $none, length $none, $options;
  }
}
for my $at (@ARGV) {
  unlock($at, $noFollow);
  my $mode = (lstat $at)[2];
  defined $mode or warn "$!\n";
  -d _ or next;
  chmod $mode & 07777 | 0700, $at;
  opendir my $folder, $at or next;
  chdir $folder or next;
  lstat or unlock("./$_/", $noFollowAny) for readdir $folder;
}`;

const lockedFolder = String.raw`-type d \( -acl -o -flags +uchg,uappnd -o ! -perm -u=rwx \)`;

const freeIn = (folders: string, runOnFiles: string) =>
  String.raw`find "$@" -mindepth 1 \( ${folders} -execdir /usr/bin/perl -e "$free" "$flags" {} ';' -o ! -type d -links 1 ${runOnFiles} /usr/bin/perl -e "$free" "$flags" {} + \)`;

const isMoreThanChange =
  'printf "%s" "$failed" | grep -qv -e "No such file or directory$" -e "Not a directory$" -e "Directory not empty$"';

const unlockScript = (keepsFlags: boolean) =>
  [
    `free='${freeProgram}'; flags=${keepsFlags ? "keep-flags" : "clear-flags"}; for at; do [ -L "$at" ] || /usr/bin/perl -e "$free" "$flags" "$at"; done`,
    `failed=$(LC_ALL=C; export LC_ALL; ${freeIn(lockedFolder, "-exec")} 2>&1)`,
    `if ${isMoreThanChange}; then ${freeIn("-type d", "-execdir")}; fi`,
  ].join("; ");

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
