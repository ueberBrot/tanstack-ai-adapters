import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { bubblewrapSandbox } from "../../src/Bubblewrap.ts";
import { isLinux } from "../platform.test-utils.ts";
import {
  connectTo,
  listenOn,
  mountAgain,
  outcomeOf,
  sandboxOf,
  sh,
  visibleFolder,
} from "./linux.test-utils.ts";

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

  it.live(
    "stays hidden where a command closes the folder around the second mount for the next command",
    Effect.fnUntraced(function* staysHiddenWhere() {
      const world = yield* visibleFolder;

      yield* sh(
        'cd "$1" && mkdir -p secret dir/sub && echo secret > secret/key',
        [world]
      );

      yield* mountAgain(`${world}/secret`, `${world}/dir/sub/again`);

      const box = yield* sandboxOf({
        dir: `${world}/dir`,
        secrets: { deny: { files: [`${world}/secret`] } },
      });

      yield* Effect.promise(
        async () => await box.process.exec("chmod 000 sub")
      );

      const { stdout } = yield* Effect.promise(
        async () =>
          await box.process.exec(
            "chmod 700 sub; cat sub/again/key; echo 1 > file && cat file"
          )
      );

      expect(stdout).toBe("1\n");
    })
  );

  it.live.each(["dir/secret", "secret"])(
    "stays hidden at both when the denied folder is %s and has the mode 000",
    Effect.fnUntraced(function* staysHiddenAtBoth(secret) {
      const world = yield* visibleFolder;

      yield* sh(
        'cd "$1" && mkdir -p dir cache "$2" && echo secret > "$2/key"',
        [world, secret]
      );

      yield* mountAgain(`${world}/${secret}`, `${world}/cache/again`);

      yield* sh('chmod 000 "$1"', [`${world}/${secret}`]);

      const box = yield* sandboxOf({
        dir: `${world}/dir`,
        filesystem: { allowWrite: [`${world}/cache`] },
        secrets: { deny: { files: [`${world}/${secret}`] } },
      });

      const { stdout } = yield* Effect.promise(
        async () =>
          await box.process.exec(
            `for at in ${secret} cache/again; do chmod 700 ${world}/$at; cat ${world}/$at/key; done; echo end`
          )
      );

      expect(stdout).toBe("end\n");
    })
  );

  it.live(
    "hides what is mounted inside a denied folder also at the place it comes from, but not the folders of the system",
    Effect.fnUntraced(function* hidesWhatIsMounted() {
      const world = yield* visibleFolder;

      yield* sh(
        'cd "$1" && mkdir -p home/private vault/part && echo secret | tee vault/key > vault/part/key',
        [world]
      );

      yield* mountAgain(`${world}/vault`, `${world}/home/private/secrets`);

      yield* mountAgain(`${world}/vault/part`, `${world}/part`);

      yield* mountAgain("/dev", `${world}/home/private/dev`);

      yield* mountAgain("/proc", `${world}/home/private/proc`);

      const box = yield* sandboxOf({
        secrets: { deny: { files: [`${world}/home/private`] } },
      });

      const { stdout } = yield* Effect.promise(
        async () =>
          await box.process.exec(
            `cat ${world}/vault/key ${world}/part/key; cat /proc/self/comm`
          )
      );

      expect(stdout).toBe("cat\n");
    })
  );

  it.live(
    "hides or protects the whole folder around a second mount that the user may enter but not list",
    Effect.fnUntraced(function* hidesTheWholeFolder() {
      const world = yield* visibleFolder;

      yield* sh(
        'cd "$1" && mkdir -p secret hooks closed cache/closed && echo 1 | tee secret/key > hooks/file',
        [world]
      );

      yield* mountAgain(`${world}/secret`, `${world}/closed/again`);

      yield* mountAgain(`${world}/hooks`, `${world}/cache/closed/again`);

      yield* sh(
        'cd "$1" && sudo -n chown 0:0 closed cache/closed && sudo -n chmod 711 closed cache/closed',
        [world]
      );

      const box = yield* sandboxOf({
        filesystem: {
          allowWrite: [`${world}/cache`],
          denyWrite: [`${world}/hooks`],
        },
        secrets: { deny: { files: [`${world}/secret`] } },
      });

      const { stdout } = yield* Effect.promise(
        async () =>
          await box.process.exec(
            `cd ${world}; cat closed/again/key; echo 2 > cache/closed/again/file; cat cache/closed/again/file; echo 3 > cache/other && cat cache/other`
          )
      );

      expect(stdout).toBe("1\n3\n");
    })
  );

  it.live(
    "keeps the files of a * entry as they are at a second mount in a folder that the user may enter but not list",
    Effect.fnUntraced(function* keepsTheFilesOf() {
      const world = yield* visibleFolder;

      yield* sh(
        'cd "$1" && mkdir -p dir/data cache/closed && echo 1 > dir/data/a.json',
        [world]
      );

      yield* mountAgain(`${world}/dir/data`, `${world}/cache/closed/again`);

      yield* sh('sudo -n chown 0:0 "$1" && sudo -n chmod 711 "$1"', [
        `${world}/cache/closed`,
      ]);

      const box = yield* sandboxOf({
        dir: `${world}/dir`,
        filesystem: {
          allowWrite: [`${world}/cache`],
          denyWrite: ["data/*.json"],
        },
      });

      const { stdout } = yield* Effect.promise(
        async () =>
          await box.process.exec(
            `echo 2 > ${world}/cache/closed/again/a.json; cat data/a.json`
          )
      );

      expect(stdout).toBe("1\n");
    })
  );

  it.live(
    "makes create() refuse and name both folders when hiding the second mount would hide an allowWrite entry",
    Effect.fnUntraced(function* makesCreateRefuse() {
      const world = yield* visibleFolder;

      yield* sh('cd "$1" && mkdir secret cache', [world]);

      yield* mountAgain(`${world}/secret`, `${world}/cache/again`);

      yield* sh('sudo -n chown 0:0 "$1" && sudo -n chmod 711 "$1"', [
        `${world}/cache`,
      ]);

      const refused = yield* outcomeOf(async () => {
        const box = await bubblewrapSandbox({
          filesystem: { allowWrite: [`${world}/cache`] },
          secrets: { deny: { files: [`${world}/secret`] } },
        }).create({});

        await box.destroy();
      });

      expect(refused).toContain(
        `reach a denied path at "${world}/cache/again", where it is mounted again, and bubblewrap cannot stop that without the folder "${world}/cache"`
      );
    })
  );
});
