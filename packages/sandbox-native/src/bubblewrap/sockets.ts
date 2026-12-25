import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { RulesRefused } from "../platform/rules.ts";
import { isBelow } from "./walk.ts";

const socketTable = "/proc/net/unix";

const betweenPaths = /(?<row>\n(?:\S+:(?: [\dA-F]+){5} +\d+ ?|$))/u;

const longestPath = 108;

const pathsIn = (table: string) => {
  const [, ...cut] = table.split(betweenPaths);
  const paths = new Set<string>();

  for (let start = 1; start < cut.length; start += 2) {
    for (let end = start + 1; end <= cut.length; end += 2) {
      const path = cut.slice(start, end).join("");

      if (path.length > longestPath) {
        break;
      }

      if (path.startsWith("/")) {
        paths.add(path);
      }
    }
  }

  return paths;
};

export const hostSockets = Effect.gen(function* readSocketTable() {
  const fs = yield* FileSystem.FileSystem;

  const table = yield* fs.readFileString(socketTable).pipe(
    Effect.mapError(
      ({ message }) =>
        new RulesRefused({
          message: `bubblewrap: the unix sockets of this host cannot be hidden from commands, because ${socketTable}, which lists them, cannot be read: ${message}`,
        })
    )
  );

  return pathsIn(table);
});

const digitIn = (mode: number, place: number) => Math.floor(mode / place) % 8;

const isOwn = ({ uid }: FileSystem.File.Info) =>
  Option.contains(uid, process.getuid?.());

const ofMode = (info: FileSystem.File.Info) => {
  const groups = [process.getegid?.(), ...(process.getgroups?.() ?? [])];
  const isOfGroup = groups.some((own) => Option.contains(info.gid, own));
  const others = isOfGroup ? 0o010 : 0o001;

  return [digitIn(info.mode, isOwn(info) ? 0o100 : others)];
};

const withAcl = (info: FileSystem.File.Info) =>
  (isOwn(info) ? [0o100] : [0o010, 0o001]).map((place) =>
    digitIn(info.mode, place)
  );

const uses = {
  connect: {
    access: { writable: true },
    digitsForRoot: withAcl,
    digits: new Set([2, 3, 6, 7]),
    suffix: "",
  },
  enter: {
    access: { ok: true },
    digitsForRoot: withAcl,
    digits: new Set([1, 3, 5, 7]),
    suffix: "/.",
  },
  list: {
    access: { readable: true },
    digitsForRoot: ofMode,
    digits: new Set([5, 7]),
    suffix: "/.",
  },
};

const isRoot = () => process.getuid?.() === 0;

const isAllowed = Effect.fnUntraced(function* mayCommand(
  use: keyof typeof uses,
  at: string,
  info: FileSystem.File.Info
) {
  const fs = yield* FileSystem.FileSystem;
  const { access, digits, digitsForRoot, suffix } = uses[use];

  return isRoot()
    ? digitsForRoot(info).some((digit) => digits.has(digit))
    : yield* Effect.isSuccess(fs.access(`${at}${suffix}`, access));
});

const foldersAbove = Effect.fnUntraced(function* foldersOf(at: string) {
  const path = yield* Path.Path;
  const folders: string[] = [];

  for (
    let folder = path.dirname(at);
    folder !== path.dirname(folder);
    folder = path.dirname(folder)
  ) {
    folders.push(folder);
  }

  return folders;
});

const isPassed = Effect.fnUntraced(function* mayPass(
  steps: readonly (readonly [path: string, use: keyof typeof uses])[],
  isWritable: (path: string) => boolean
) {
  const fs = yield* FileSystem.FileSystem;

  let isOpened = false;

  for (const [step, use] of steps) {
    const info = yield* Effect.option(fs.lstat(step));

    if (Option.isNone(info)) {
      return isOpened;
    }

    if (!(yield* isAllowed(use, step, info.value))) {
      if (!isOwn(info.value) || !isWritable(step)) {
        return false;
      }

      isOpened = true;
    }
  }

  return true;
});

const foldersToEnter = (at: string) =>
  foldersAbove(at).pipe(
    Effect.map((folders) =>
      folders.toReversed().map((folder) => [folder, "enter"] as const)
    )
  );

export const isReachable = Effect.fnUntraced(function* canReach(
  at: string,
  isWritable: (path: string) => boolean
) {
  return yield* isPassed(yield* foldersToEnter(at), isWritable);
});

export const isConnectable = Effect.fnUntraced(function* canConnect(
  at: string,
  isWritable: (path: string) => boolean
) {
  return yield* isPassed(
    [...(yield* foldersToEnter(at)), [at, "connect"]],
    isWritable
  );
});

const opensToBubblewrap = Effect.fnUntraced(
  function* canMountIn(folder: string) {
    const fs = yield* FileSystem.FileSystem;
    const info = yield* fs.lstat(folder);

    yield* fs.access(`${folder}/.`, { ok: true });

    return (
      (isOwn(info) && Option.contains(info.gid, process.getgid?.())) ||
      (yield* isAllowed("list", folder, info))
    );
  },
  Effect.orElseSucceed(() => false)
);

export const outermostClosed = Effect.fnUntraced(function* closedFolderAbove(
  at: string,
  mounted: readonly string[]
) {
  let closed = Option.none<string>();

  for (const folder of yield* foldersAbove(at)) {
    if (mounted.some((place) => isBelow(folder, place))) {
      break;
    }

    if (!(yield* opensToBubblewrap(folder))) {
      closed = Option.some(folder);
    }
  }

  return closed;
});
