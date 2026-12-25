import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { isLinux } from "../platform.test-utils.ts";
import {
  connectTo,
  listenOn,
  sandboxOf,
  sh,
  visibleFolder,
} from "./linux.test-utils.ts";

const mountAgain = (from: string, at: string) =>
  Effect.acquireRelease(
    sh('mkdir -p "$2" && sudo -n mount --bind "$1" "$2"', [from, at]),
    () => sh('sudo -n umount "$1"', [at]).pipe(Effect.orDie)
  );

describe.skipIf(!isLinux)("a folder that is mounted at two places", () => {
  it.live(
    "hides a denied file and the socket of a host program at both, also at a mount whose name has a space",
    Effect.fnUntraced(function* hidesADeniedFile() {
      const world = yield* visibleFolder;

      yield* sh(
        'cd "$1" && mkdir -p home/secret && echo secret > home/secret/key',
        [world]
      );

      yield* mountAgain(`${world}/home`, `${world}/second mount`);

      yield* mountAgain(`${world}/home/secret`, `${world}/part`);

      const answers = yield* listenOn([`${world}/home/socket`]);

      const box = yield* sandboxOf({
        secrets: { deny: { files: [`${world}/home/secret`] } },
      });

      const { stdout } = yield* Effect.promise(
        async () =>
          await box.process.exec(
            [
              `cat ${world}/home/secret/key "${world}/second mount/secret/key" ${world}/part/key`,
              connectTo([
                `${world}/home/socket`,
                `"${world}/second mount/socket"`,
              ]),
            ].join("; ")
          )
      );

      expect(yield* answers).toBe("host");
      expect(stdout).not.toMatch(/secret|host/u);
    })
  );

  it.live(
    "keeps a path of filesystem.denyWrite as it is when an allowWrite entry holds the second mount",
    Effect.fnUntraced(function* keepsAPathOf() {
      const world = yield* visibleFolder;

      yield* sh(
        'cd "$1" && mkdir -p dir/hooks dir/conf cache && echo 1 > dir/hooks/file && echo 1 > dir/conf/a.yml',
        [world]
      );

      yield* mountAgain(`${world}/dir`, `${world}/cache/again`);

      const box = yield* sandboxOf({
        dir: `${world}/dir`,
        filesystem: {
          allowWrite: [`${world}/cache`],
          denyWrite: [`${world}/dir/hooks`, `${world}/dir/new`],
        },
      });

      yield* Effect.promise(
        async () =>
          await box.process.exec(
            `cd ${world}/cache/again && echo 2 > hooks/file; mkdir new; echo 2 > new/file; echo 2 > other`
          )
      );

      expect(
        yield* sh('cd "$1" && cat hooks/file other && ls', [`${world}/dir`])
      ).toBe("1\n2\nconf\nhooks\nother\n");
    })
  );

  it.live(
    "hides a folder inside a denied folder where it is mounted, and applies a * entry only to the folder it names",
    Effect.fnUntraced(function* hidesAFolderInside() {
      const world = yield* visibleFolder;

      yield* sh(
        'cd "$1" && mkdir -p secret/keys dir/data/sub && echo secret > secret/keys/a && echo 1 > dir/data/sub/a.json',
        [world]
      );

      yield* mountAgain(`${world}/secret/keys`, `${world}/keys`);

      yield* mountAgain(`${world}/dir/data/sub`, `${world}/dir/again`);

      const box = yield* sandboxOf({
        dir: `${world}/dir`,
        filesystem: { denyWrite: ["data/*.json"] },
        secrets: { deny: { files: [`${world}/secret`] } },
      });

      const { stdout } = yield* Effect.promise(
        async () =>
          await box.process.exec(
            `cat ${world}/keys/a; echo 2 > again/a.json; cat data/sub/a.json`
          )
      );

      expect(stdout).toBe("2\n");
    })
  );

  it.live(
    "still runs a command when a denied folder is mounted where the sandbox works",
    Effect.fnUntraced(function* stillRunsACommand() {
      const world = yield* visibleFolder;

      yield* sh('mkdir "$1/dir"', [world]);

      yield* mountAgain(world, `${world}-again`);

      yield* Effect.addFinalizer(() =>
        sh('rmdir "$1"', [`${world}-again`]).pipe(Effect.orDie)
      );

      const box = yield* sandboxOf({
        dir: `${world}/dir`,
        secrets: { deny: { files: [`${world}-again`] } },
      });

      const { stdout } = yield* Effect.promise(
        async () =>
          await box.process.exec(
            `echo 1 > file && cat file; ls ${world}-again; echo end`
          )
      );

      expect(stdout).toBe("1\nend\n");
    })
  );
});
