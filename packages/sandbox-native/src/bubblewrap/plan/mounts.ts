import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { RulesRefused } from "../../platform/rules.ts";
import { isBelow, isIn } from "../walk.ts";

const mountTable = "/proc/self/mountinfo";

const escaped = /\\(?<code>[0-7]{3})/gu;

const unescaped = (field: string) =>
  field.replaceAll(escaped, (_, code: string) =>
    String.fromCodePoint(Number.parseInt(code, 8))
  );

const mountsIn = (table: string) =>
  table
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const [id, parent, device, root = "", at = ""] = line.split(" ");

      return { at: unescaped(at), root: unescaped(root), device, id, parent };
    });

type Mount = ReturnType<typeof mountsIn>[number];

const holderIn = (mounts: readonly Mount[]) => {
  const ids = new Set(mounts.map(({ id }) => id));

  const byParent = Map.groupBy(
    mounts.toSorted((one, other) => one.at.length - other.at.length),
    ({ id, parent }) => (parent !== id && ids.has(parent) ? parent : undefined)
  );

  const holderBelow = (
    path: string,
    above: Mount | undefined
  ): Mount | undefined => {
    const next = byParent.get(above?.id)?.find(({ at }) => isIn(at, path));

    return next === undefined ? above : holderBelow(path, next);
  };

  return (path: string) => holderBelow(path, undefined);
};

export const mountedTwice = Effect.gen(function* readMountTable() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const table = yield* fs.readFileString(mountTable).pipe(
    Effect.mapError(
      ({ message }) =>
        new RulesRefused({
          message: `bubblewrap: a denied path cannot be hidden at every place where it is mounted, because ${mountTable}, which lists the mounts, cannot be read: ${message}`,
        })
    )
  );

  const mounts = mountsIn(table);
  const holderOf = holderIn(mounts);

  const isVisible = ({ at, id }: Mount) => holderOf(at)?.id === id;

  const secondsOf = (at: string) => {
    const holder = holderOf(at);

    if (holder === undefined) {
      return { parts: [], same: [] };
    }

    const onDevice = path.join(holder.root, path.relative(holder.at, at));

    const ofDevice = mounts.filter(({ device }) => device === holder.device);

    const same = ofDevice.flatMap((mount) => {
      if (!isIn(mount.root, onDevice)) {
        return [];
      }

      const second = path.join(mount.at, path.relative(mount.root, onDevice));

      return second !== at && holderOf(second)?.id === mount.id ? [second] : [];
    });

    const parts = ofDevice.flatMap((mount) =>
      isBelow(onDevice, mount.root) && !isIn(at, mount.at) && isVisible(mount)
        ? [mount.at]
        : []
    );

    return { parts, same };
  };

  const secondPaths = (at: string) => ({
    ...secondsOf(at),
    ofMountsInside: mounts
      .filter((mount) => isBelow(at, mount.at) && isVisible(mount))
      .flatMap((mount) => Object.values(secondsOf(mount.at)).flat())
      .filter((second) => !isIn(at, second)),
  });

  return { mountOf: (at: string) => holderOf(at)?.id, secondPaths };
});

export type Mounts = Effect.Success<typeof mountedTwice>;
