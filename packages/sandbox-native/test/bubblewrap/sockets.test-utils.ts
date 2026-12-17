import { zero } from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import { systemError } from "effect/PlatformError";
import * as Schema from "effect/Schema";

import { isIn } from "../../src/bubblewrap/walk.ts";

const Name = Schema.Array(
  Schema.Literals(["a", "B", ".", "é", " ", "\t", "\n", "\\n", "0001: 1 2"])
).check(Schema.isMaxLength(4));

const Digit = Schema.Int.check(Schema.isBetween({ maximum: 7, minimum: 0 }));

const Folder = Schema.Struct({
  digits: Schema.Struct({ group: Digit, others: Digit, owner: Digit }),
  isMine: Schema.Boolean,
  isOfMyGroup: Schema.Boolean,
  name: Name,
});

export const HostSocket = Schema.Struct({
  folders: Schema.Array(Folder).check(Schema.isMaxLength(3)),
  isGone: Schema.Boolean,
  isInWritable: Schema.Boolean,
  name: Name,
});

type Rights = typeof Folder.Type;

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

const modeOf = ({ digits: { group, others, owner } }: Rights) =>
  0o4_0000 + owner * 0o100 + group * 0o010 + others;

const open: Rights = {
  digits: { group: 7, others: 7, owner: 7 },
  isMine: true,
  isOfMyGroup: true,
  name: [],
};

export const placed = (
  { folders, isGone, isInWritable, name }: typeof HostSocket.Type,
  index: number
) => {
  const top = `${isInWritable ? "/work" : "/srv"}/${index}`;

  const names = folders.map(
    (folder, depth) => `${depth}${folder.name.join("")}`
  );

  const folderAt = (depth: number) => [top, ...names.slice(0, depth)].join("/");

  return {
    isGone,
    above: [open, ...folders].map(
      (rights, depth) => [folderAt(depth), rights] as const
    ),
    at: `${folderAt(names.length)}/s${name.join("")}`,
    isReached:
      !isGone &&
      folders.every(
        (folder) => mayEnter(folder) || (isInWritable && folder.isMine)
      ),
  };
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

export const kernelWith = (sockets: readonly ReturnType<typeof placed>[]) => {
  const folders = new Map<string, Rights>([
    ["/", open],
    ["/srv", open],
    ["/work", open],
    ...sockets.flatMap(({ above }) => above),
  ]);

  const mayLookIn = (folder: string) =>
    me.uid === 0 ||
    [...folders].every(
      ([above, rights]) => !isIn(above, folder) || mayEnter(rights)
    );

  const lstat = Effect.fnUntraced(function* look(path: string) {
    const parent = path.slice(0, path.lastIndexOf("/")) || "/";
    const at = path.endsWith("/.") ? parent : path;
    const folder = folders.get(at);

    if (folders.has(parent) && !mayLookIn(parent)) {
      return yield* systemError({
        _tag: "PermissionDenied",
        method: "lstat",
        module: "FileSystem",
      });
    }

    if (
      folder === undefined &&
      !sockets.some((socket) => socket.at === at && !socket.isGone)
    ) {
      return yield* systemError({
        _tag: "NotFound",
        method: "lstat",
        module: "FileSystem",
      });
    }

    return {
      atime: Option.none(),
      birthtime: Option.none(),
      blksize: Option.none(),
      blocks: Option.none(),
      dev: 1n,
      gid: Option.some(folder?.isOfMyGroup === false ? somebodyElse : me.gid),
      ino: Option.none(),
      mode: folder === undefined ? 0o14_0777 : modeOf(folder),
      mtime: Option.none(),
      nlink: Option.none(),
      rdev: Option.none(),
      size: zero,
      type: folder === undefined ? "Socket" : "Directory",
      uid: Option.some(folder?.isMine === false ? somebodyElse : me.uid),
    } satisfies FileSystem.File.Info;
  });

  const access = Effect.fnUntraced(function* list(path: string) {
    yield* lstat(path);

    const rights = folders.get(path.replace(/\/\.$/u, ""));

    if (me.uid !== 0 && rights !== undefined && !mayList(rights)) {
      yield* systemError({
        _tag: "PermissionDenied",
        method: "access",
        module: "FileSystem",
      });
    }
  });

  return {
    canMount: (path: string) =>
      [...folders].every(
        ([above, rights]) =>
          above === path ||
          !isIn(above, path) ||
          (mayEnter(rights) && mayList(rights))
      ),
    layer: FileSystem.layerNoop({
      access,
      lstat,
      exists: () => Effect.succeed(true),
      readFileString: () =>
        Effect.succeed(tableOf(sockets.map((socket) => socket.at))),
      realPath: Effect.succeed,
    }),
  };
};
