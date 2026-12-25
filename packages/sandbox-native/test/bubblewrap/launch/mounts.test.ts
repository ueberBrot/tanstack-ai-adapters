import * as NodePath from "@effect/platform-node-shared/NodePath";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { mountedTwice } from "../../../src/bubblewrap/plan/mounts.ts";
import { isIn } from "../../../src/bubblewrap/walk.ts";

const Folder = Schema.Array(Schema.Literals(["a", "b c"])).check(
  Schema.isMaxLength(2)
);

const Mounts = Schema.Array(
  Schema.Struct({
    at: Folder,
    device: Schema.Literals(["0:1", "0:2"]),
    root: Folder,
  })
).check(Schema.isMaxLength(5));

const pathOf = (names: readonly string[]) => `/${names.join("/")}`;

const universe = [
  [],
  ["a"],
  ["b c"],
  ["a", "a"],
  ["a", "b c"],
  ["b c", "a"],
  ["b c", "b c"],
  ["a", "a", "a"],
  ["a", "b c", "a"],
  ["b c", "a", "b c"],
].map(pathOf);

const mountsWith = (table: string) =>
  mountedTwice.pipe(
    Effect.provide([
      FileSystem.layerNoop({ readFileString: () => Effect.succeed(table) }),
      NodePath.layer,
    ])
  );

const holdsIn = (folders: readonly string[]) => (path: string) =>
  folders.some((folder) => isIn(folder, path));

const escaped = (path: string) => path.replaceAll(" ", String.raw`\040`);

describe("the other paths of a file on Linux", () => {
  it.live.prop(
    "are all those at which a mount shows the same file or a part of what the folder shows, for every order of mounts",
    [Mounts],
    ([mounts]) =>
      Effect.gen(function* compareWithModel() {
        const path = yield* Path.Path;

        const mounted = [{ at: [], device: "0:1", root: [] }, ...mounts].map(
          ({ at, device, root }) => ({
            at: pathOf(at),
            root: pathOf(root),
            device,
          })
        );

        const holderOf = (at: string, before = mounted.length) =>
          mounted.slice(0, before).findLastIndex((mount) => isIn(mount.at, at));

        const fileAt = (at: string) => {
          const mount = mounted[holderOf(at)];

          return mount === undefined
            ? "none"
            : path.resolve(
                "/",
                mount.device,
                `.${mount.root}`,
                path.relative(mount.at, at)
              );
        };

        const table = mounted.map(
          ({ at, device, root }, index) =>
            `${index + 1} ${holderOf(at, index) + 1} ${device} ${escaped(root)} ${escaped(at)} rw - ext4 /dev/disk rw\n`
        );

        const { mountOf, secondPaths } = yield* mountsWith(
          table.toReversed().join("")
        );

        return universe.every((at) => {
          const { ofMountsInside, parts, same } = secondPaths(at);
          const others = [...parts, ...ofMountsInside];
          const isFound = holdsIn([...same, ...others]);
          const outside = universe.filter((other) => !isIn(at, other));

          const holdsFileOf = holdsIn(
            universe.flatMap((below) =>
              isIn(at, below) ? [fileAt(below)] : []
            )
          );

          return (
            same.every((other) => fileAt(other) === fileAt(at)) &&
            others.every(
              (other) => !isIn(at, other) && holdsFileOf(fileAt(other))
            ) &&
            universe.every(
              (other) =>
                (mountOf(other) === mountOf(at)) ===
                  (holderOf(other) === holderOf(at)) &&
                (other === at ||
                  fileAt(other) !== fileAt(at) ||
                  same.includes(other))
            ) &&
            outside.every(
              (other) => !holdsFileOf(fileAt(other)) || isFound(other)
            )
          );
        });
      }).pipe(Effect.provide(NodePath.layer)),
    { arbitrary: { runs: 1000 } }
  );

  it.live(
    "are none in a table that shows no mount of the root folder, as after chroot",
    Effect.fnUntraced(function* areNoneInA() {
      const { secondPaths } = yield* mountsWith(
        "30 20 0:1 / /data rw - ext4 /dev/disk rw\n"
      );

      expect([secondPaths("/home/a"), secondPaths("/data/a")]).toStrictEqual([
        { ofMountsInside: [], parts: [], same: [] },
        { ofMountsInside: [], parts: [], same: [] },
      ]);
    })
  );
});
