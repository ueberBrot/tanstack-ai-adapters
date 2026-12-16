import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Stream from "effect/Stream";

import type { Launch, Surroundings } from "../platform/platform.ts";
import { RulesRefused } from "../platform/rules.ts";
import { removeRemade } from "./covers.ts";
import { coverMode, hold } from "./placeholders.ts";
import { placeholdersOf, placesOf } from "./plan.ts";
import type { PlanInput } from "./plan.ts";
import { started } from "./start.ts";

export const bwrap = "/usr/bin/bwrap";

const systemFolders = ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64"];

const escapedQuote = String.raw`'\''`;

const quote = (text: string) => `'${text.replaceAll("'", escapedQuote)}'`;

type Places = Effect.Success<ReturnType<typeof placesOf>>;

const permsOf = ({ keep }: { readonly keep: boolean }) =>
  keep ? [] : ["--perms", coverMode];

const hiding = Effect.fnUntraced(function* hide(at: string) {
  const fs = yield* FileSystem.FileSystem;
  const { type } = yield* fs.lstat(at);

  if (type === "Directory") {
    return { args: ["--perms", "0000", "--tmpfs", at], sealed: [at] };
  }

  yield* removeRemade(at);

  return { args: ["--ro-bind", "/dev/null", at], sealed: [] };
});

const mountOf = Effect.fnUntraced(function* mount([at, place]: Places[number]) {
  const unlessGone = ["--ro-bind", at, at];

  switch (place._tag) {
    case "Absent": {
      return {
        args: [...unlessGone, ...permsOf(place), "--tmpfs", at],
        sealed: [at],
      };
    }

    case "Other": {
      yield* removeRemade(at);

      return { args: [...unlessGone, "--tmpfs", at], sealed: [at] };
    }

    case "Hidden": {
      const { args, sealed } = yield* hiding(at);

      return { args: [...unlessGone, ...args], sealed };
    }

    case "Link": {
      return { args: ["--symlink", place.to, at], sealed: [] };
    }

    case "Private": {
      return { args: ["--tmpfs", at], sealed: [] };
    }

    case "Read": {
      return { args: unlessGone, sealed: [] };
    }

    case "Write": {
      return { args: ["--bind", at, at], sealed: [] };
    }

    default: {
      return place satisfies never;
    }
  }
});

const identityOnDisk = Effect.fnUntraced(function* identity(at: string) {
  const fs = yield* FileSystem.FileSystem;
  const { dev, ino, type } = yield* fs.lstat(at);

  return type === "SymbolicLink" || Option.isNone(ino)
    ? yield* new RulesRefused({
        message: `bubblewrap: ${JSON.stringify(at)} was replaced with a link`,
      })
    : `${dev}:${ino.value}`;
});

const guardOf = Effect.fnUntraced(function* guardMounts(places: Places) {
  const bound = places
    .filter(([, { _tag }]) => _tag === "Read" || _tag === "Write")
    .map(([at]) => at);

  if (bound.length === 0) {
    return "";
  }

  const identities = yield* Effect.all(bound.map(identityOnDisk));

  return `[ "$(PATH=/usr/bin:/bin stat -c %d:%i -- ${bound.map(quote).join(" ")})" = ${quote(identities.join("\n"))} ] || { echo "bubblewrap: a folder of the sandbox was replaced while the command started" >&2; exit 125; }`;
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

  yield* Effect.all(placeholdersOf(places).map(hold), { discard: true });

  const guard = yield* guardOf(places);
  const mounts = yield* Effect.all(places.map(mountOf));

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
