import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { pipe } from "effect/Function";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as CommandLine from "effect/process/CommandLine";
import * as Record from "effect/Record";
import * as Stream from "effect/Stream";

import type { Launch, Surroundings } from "../platform/platform.ts";
import { RulesRefused } from "../platform/rules.ts";
import { removeRemade } from "./covers.ts";
import { coverMode, hold } from "./placeholders.ts";
import type { PlanInput } from "./plan/input.ts";
import { placeholdersOf, placesOf } from "./plan/plan.ts";
import { started } from "./start.ts";

export const bwrap = "/usr/bin/bwrap";

const systemFolders = ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64"];

type Places = Effect.Success<ReturnType<typeof placesOf>>;

const isBound = Predicate.or(
  Predicate.isTagged("Read"),
  Predicate.isTagged("Write")
);

const permsOf = ({ keep }: { readonly keep: boolean }) =>
  keep ? [] : ["--perms", coverMode];

const hidden = Effect.fnUntraced(function* hide(at: string) {
  const fs = yield* FileSystem.FileSystem;
  const { type } = yield* fs.lstat(at);

  if (type === "Directory") {
    return {
      args: ["--ro-bind", at, at, "--perms", "0000", "--tmpfs", at],
      sealed: [at],
    };
  }

  yield* removeRemade(at);

  return {
    args: ["--ro-bind", at, at, "--ro-bind", "/dev/null", at],
    sealed: [],
  };
});

const mountOf = ([at, place]: Places[number]) =>
  Match.value(place).pipe(
    Match.tag("Absent", (stoodIn) =>
      Effect.succeed({
        args: ["--ro-bind", at, at, ...permsOf(stoodIn), "--tmpfs", at],
        sealed: [at],
      })
    ),
    Match.tag("Other", ({ inWritable }) =>
      inWritable
        ? removeRemade(at).pipe(
            Effect.as({
              args: ["--ro-bind", at, at, "--tmpfs", at],
              sealed: [at],
            })
          )
        : Effect.succeed({
            args: ["--perms", "0555", "--tmpfs", at],
            sealed: [],
          })
    ),
    Match.tag("Hidden", () => hidden(at)),
    Match.tag("Link", ({ to }) =>
      Effect.succeed({ args: ["--symlink", to, at], sealed: [] })
    ),
    Match.tag("Private", () =>
      Effect.succeed({ args: ["--tmpfs", at], sealed: [] })
    ),
    Match.tag("Read", () =>
      Effect.succeed({ args: ["--ro-bind", at, at], sealed: [] })
    ),
    Match.tag("Write", () =>
      Effect.succeed({ args: ["--bind", at, at], sealed: [] })
    ),
    Match.exhaustive
  );

const identityOnDisk = Effect.fnUntraced(function* identity(at: string) {
  const fs = yield* FileSystem.FileSystem;
  const { dev, ino, type } = yield* fs.lstat(at);

  return type === "SymbolicLink" || Option.isNone(ino)
    ? yield* new RulesRefused({
        message: `bubblewrap: ${JSON.stringify(at)} was replaced with a link`,
      })
    : `${dev}:${ino.value}`;
});

const wordsOf = (words: readonly string[]) =>
  Effect.fromResult(CommandLine.join(words)).pipe(
    Effect.mapError(
      ({ message }) => new RulesRefused({ message: `bubblewrap: ${message}` })
    )
  );

const guardOf = Effect.fnUntraced(function* guardMounts(places: Places) {
  const bound = places.filter(([, place]) => isBound(place)).map(([at]) => at);

  if (bound.length === 0) {
    return "";
  }

  const identities = yield* pipe(bound, Effect.forEach(identityOnDisk));

  const stat = yield* wordsOf(["stat", "-c", "%d:%i", "--", ...bound]);
  const expected = yield* wordsOf([identities.join("\n")]);

  return `[ "$(PATH=/usr/bin:/bin ${stat})" = ${expected} ] || { echo "bubblewrap: a folder of the sandbox was replaced while the command started" >&2; exit 125; }`;
});

export interface LaunchInput {
  readonly extra?: readonly string[];
  readonly plan: PlanInput;
  readonly script: (guard: string, started: string) => readonly string[];
  readonly surroundings: Surroundings;
}

export const launch = Effect.fnUntraced(function* launchInBubblewrap({
  extra = [],
  plan,
  script,
  surroundings: { cwd, env },
}: LaunchInput) {
  const places = yield* placesOf(plan);

  yield* Effect.forEach(placeholdersOf(places), hold, { discard: true });

  const guard = yield* guardOf(places);
  const mounts = yield* pipe(places, Effect.forEach(mountOf));

  const args = [
    ...(plan.everything
      ? ["--ro-bind", "/", "/"]
      : systemFolders.flatMap((folder) => ["--ro-bind-try", folder, folder])),
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    ...mounts.flatMap((mount) => mount.args),
    ...extra,
    ...mounts
      .flatMap(({ sealed }) => sealed)
      .flatMap((at) => ["--remount-ro", at]),
    "--unshare-user",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-net",
    "--cap-drop",
    "ALL",
    "--die-with-parent",
    "--new-session",
    ...Record.toEntries(env).flatMap(([name, value]) => [
      "--setenv",
      name,
      value,
    ]),
    "--chdir",
    cwd,
  ];

  if (args.some((arg) => arg.includes("\0"))) {
    return yield* new RulesRefused({
      message:
        "bubblewrap: a path or an environment variable has a NUL character",
    });
  }

  return {
    argv: [
      bwrap,
      "--args",
      "4",
      "--info-fd",
      "3",
      "/bin/sh",
      "-c",
      ...script(guard, started),
    ],
    options: {
      additionalFds: {
        fd3: { type: "output" },
        fd4: {
          stream: Stream.make(`${args.join("\0")}\0`).pipe(Stream.encodeText),
          type: "input",
        },
        fd5: { type: "output" },
        fd6: { type: "input" },
      },
      cwd: "/",
      env: {},
    },
  } satisfies Launch;
});
