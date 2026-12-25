import { zero } from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import { systemError } from "effect/PlatformError";
import * as Schema from "effect/Schema";

import { isBelow, isIn } from "../../../src/bubblewrap/walk.ts";

export const forgedRow =
  "\n0000000000000000: 00000002 00000000 00010000 0001 01 1 ";

const Name = Schema.Array(
  Schema.Literals([
    "a",
    "B",
    ".",
    "é",
    " ",
    "\t",
    "\n",
    "\\n",
    "0001: 1 2",
    forgedRow,
  ])
).check(Schema.isMaxLength(4));

const Digit = Schema.Int.check(Schema.isBetween({ maximum: 7, minimum: 0 }));

const Depth = Schema.Int.check(Schema.isBetween({ maximum: 3, minimum: 0 }));

const HostRights = Schema.Struct({
  digits: Schema.Struct({ group: Digit, others: Digit, owner: Digit }),
  isMine: Schema.Boolean,
  isOfMyGroup: Schema.Boolean,
});

type Rights = typeof HostRights.Type;

export const HostTree = Schema.Struct({
  allowed: Schema.Option(Depth),
  folders: Schema.Array(
    Schema.Struct({ name: Name, rights: HostRights })
  ).check(Schema.isMaxLength(3)),
  isInWritable: Schema.Boolean,
  onPath: Schema.Option(Depth),
  sockets: Schema.Array(
    Schema.Struct({
      depth: Depth,
      name: Name,
      now: Schema.Literals(["File", "Gone", "Socket"]),
      rights: HostRights,
    })
  ).check(Schema.isMaxLength(2)),
});

const longestSocketPath = 108;

const me = { gid: process.getgid?.() ?? 0, uid: process.getuid?.() ?? 0 };

const somebodyElse = 4242;

const myDigit = ({
  digits: { group, others, owner },
  isMine,
  isOfMyGroup,
}: Rights) => {
  if (isMine) {
    return owner;
  }

  return isOfMyGroup ? group : others;
};

const mayEnter = (folder: Rights) => myDigit(folder) % 2 === 1;

const mayList = (folder: Rights) => myDigit(folder) >= 4;

const mayWrite = (socket: Rights) => [2, 3, 6, 7].includes(myDigit(socket));

const permissionsOf = ({ digits: { group, others, owner } }: Rights) =>
  owner * 0o100 + group * 0o010 + others;

const open: Rights = {
  digits: { group: 7, others: 7, owner: 7 },
  isMine: true,
  isOfMyGroup: true,
};

const tableOf = (paths: readonly string[]) =>
  [
    "Num       RefCount Protocol Flags    Type St Inode Path",
    "00000000a1b2c3d4: 00000003 00000000 00000000 0001 03 11549",
    "00000000a1b2c3d5: 00000002 00000000 00010000 0001 01    77 @/abstract",
    ...paths.map(
      (path) =>
        `00000000a1b2c3d6: 00000002 00000000 00010000 0001 01 11549853 ${path}`
    ),
    "",
  ].join("\n");

const placed = (
  { allowed, folders, isInWritable, onPath, sockets }: typeof HostTree.Type,
  index: number
) => {
  const top = `${isInWritable ? "/work" : "/srv"}/${index}`;

  const names = folders.map(({ name }, depth) => `${depth}${name.join("")}`);

  const folderAt = (depth: number) => [top, ...names.slice(0, depth)].join("/");

  return {
    allowed: allowed.pipe(Option.map(folderAt), Option.toArray),
    folders: [open, ...folders.map(({ rights }) => rights)].map(
      (rights, depth) => [folderAt(depth), rights] as const
    ),
    onPath: onPath.pipe(Option.map(folderAt), Option.toArray),
    sockets: sockets.map(({ depth, name, now, rights }, nth) => ({
      at: `${folderAt(depth)}/s${nth}${name.join("")}`,
      now,
      rights,
    })),
  };
};

const emptyTables = new Map([
  ["/proc/net/unix", tableOf([])],
  ["/proc/self/mountinfo", ""],
]);

export const withEmptyTables = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.updateService(effect, FileSystem.FileSystem, (fs) => ({
    ...fs,
    readFileString: (path, encoding) => {
      const table = emptyTables.get(path);

      return table === undefined
        ? fs.readFileString(path, encoding)
        : Effect.succeed(table);
    },
  }));

const refused = (method: string, _tag: "NotFound" | "PermissionDenied") =>
  systemError({ _tag, method, module: "FileSystem" });

export const hostWith = (trees: readonly (typeof HostTree.Type)[]) => {
  const all = trees.map(placed);

  const sockets = all
    .flatMap((tree) => tree.sockets)
    .filter(
      ({ at }) => new TextEncoder().encode(at).length <= longestSocketPath
    );

  const folders = new Map<string, Rights>([
    ["/", open],
    ["/srv", open],
    ["/work", open],
    ...all.flatMap((tree) => tree.folders),
  ]);

  const above = (path: string) =>
    [...folders].filter(([folder]) => isBelow(folder, path));

  const isSeen = (path: string) =>
    me.uid === 0 || above(path).every(([, rights]) => mayEnter(rights));

  const canMount = (path: string) =>
    isSeen(path) &&
    above(path).every(
      ([, rights]) =>
        (rights.isMine && rights.isOfMyGroup) ||
        (mayEnter(rights) && mayList(rights))
    );

  const allowWrite = all.flatMap((tree) => tree.allowed).filter(canMount);

  const onPath = all
    .flatMap((tree) => tree.onPath)
    .filter((folder) => isSeen(folder) && !folder.includes(":"));

  const mayChange = (path: string, { isMine }: Rights) =>
    isMine && ["/work", ...allowWrite].some((writable) => isIn(writable, path));

  const there = new Map<
    string,
    { readonly rights: Rights; readonly type: FileSystem.File.Type }
  >();

  for (const [at, rights] of folders) {
    there.set(at, { rights, type: "Directory" });
  }

  for (const { at, now, rights } of sockets) {
    if (now !== "Gone") {
      there.set(at, { rights, type: now });
    }
  }

  const lstat = Effect.fnUntraced(function* look(path: string) {
    const found = there.get(path);

    if (!isSeen(path)) {
      return yield* refused("lstat", "PermissionDenied");
    }

    if (found === undefined) {
      return yield* refused("lstat", "NotFound");
    }

    const { rights, type } = found;

    return {
      type,
      atime: Option.none(),
      birthtime: Option.none(),
      blksize: Option.none(),
      blocks: Option.none(),
      dev: 1n,
      gid: Option.some(rights.isOfMyGroup ? me.gid : somebodyElse),
      ino: Option.none(),
      mode: 0o10_0000 + permissionsOf(rights),
      mtime: Option.none(),
      nlink: Option.none(),
      rdev: Option.none(),
      size: zero,
      uid: Option.some(rights.isMine ? me.uid : somebodyElse),
    } satisfies FileSystem.File.Info;
  });

  const access: FileSystem.FileSystem["access"] = Effect.fnUntraced(
    function* tryAccess(path, options) {
      const at = path.replace(/\/\.$/u, "");

      yield* lstat(at);

      const rights = there.get(at)?.rights ?? open;

      const isAllowed = [
        at === path || mayEnter(rights),
        options?.readable !== true || mayList(rights),
        options?.writable !== true || mayWrite(rights),
      ].every(Boolean);

      if (me.uid !== 0 && !isAllowed) {
        yield* refused("access", "PermissionDenied");
      }
    }
  );

  const layer = FileSystem.layerNoop({
    access,
    lstat,
    exists: () => Effect.succeed(true),
    readFileString: (path) =>
      Effect.succeed(
        path === "/proc/net/unix" ? tableOf(sockets.map(({ at }) => at)) : ""
      ),
  });

  return {
    allowWrite,
    canMount,
    layer,
    onPath,
    sockets: sockets.map(({ at, now, rights }) => {
      const steps = [
        ...above(at).map(
          ([folder, own]) =>
            [folder, mayEnter(own) || mayChange(folder, own)] as const
        ),
        [at, mayWrite(rights) || mayChange(at, rights)] as const,
      ];

      return {
        at,
        isReached: now === "Socket" && steps.every(([, isPassed]) => isPassed),
        mayBeReached:
          (now === "Socket" || !isSeen(at)) &&
          steps.every(([step, isPassed]) => isPassed || !isSeen(step)),
        places: steps.flatMap(([step]) => (canMount(step) ? [step] : [])),
      };
    }),
  };
};
