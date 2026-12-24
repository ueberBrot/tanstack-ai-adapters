import { describe, expect, it } from "@effect/vitest";
import { uuidV4Unsafe } from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";

import { Networks } from "../../src/platform/network.ts";
import { Platform } from "../../src/platform/platform.ts";
import { isLinux } from "../platform.test-utils.ts";
import { hostWithPlatform, startUpstream } from "../sandbox.test-utils.ts";
import { mayFail } from "../shell.test-utils.ts";
import { sandboxOf, sh, visibleFolder } from "./linux.test-utils.ts";

const names = (text: string) => text.split("\n").filter(Boolean);

const connectTo = (path: string) =>
  `node -e 'require("node:net").connect(${path}).on("connect", () => { console.log("reached"); process.exit(); }).on("error", (error) => console.log(error.code))'`;

describe.skipIf(!isLinux)("the promises of bubblewrapSandbox()", () => {
  it.live(
    "keeps a denied path that does not exist away from the folder and from git, and leaves nothing when the command ends",
    Effect.fnUntraced(function* keepsADeniedPath() {
      const dir = yield* visibleFolder;

      yield* sh('cd "$1" && git init -q && mkdir .github && echo a > b', [dir]);

      const box = yield* sandboxOf({
        filesystem: { denyWrite: [".envrc", ".github/workflows"] },
        secrets: { deny: { files: [`${dir}/secrets/key`] } },
        dir,
      });

      const { stderr, stdout } = yield* Effect.promise(
        async () =>
          await box.process.exec(
            [
              "for path in .envrc .github/workflows secrets; do",
              '  echo evil > $path; echo evil > $path/x; rm -rf $path; mv $path "$TMPDIR"',
              mayFail("done"),
              "git status --porcelain --untracked-files=all",
              "git add -A && git diff --cached --name-only",
            ].join("\n")
          )
      );

      expect(stderr).toBe("");
      expect(names(stdout)).toStrictEqual(["?? b", "b"]);

      expect(
        yield* sh('cd "$1" && find . -path ./.git -prune -o -print | sort', [
          dir,
        ])
      ).toBe(".\n./.github\n./b\n");
    })
  );

  it.live(
    "makes a missing filesystem.allowWrite entry as a folder, with the folders above it, and lets a command change a listed file",
    Effect.fnUntraced(function* makesAMissingFilesystem() {
      const outside = yield* visibleFolder;

      yield* sh('echo before > "$1/listed"', [outside]);

      const entries = [`${outside}/new/deep`, `${outside}/listed`];

      const box = yield* sandboxOf({ filesystem: { allowWrite: entries } });

      expect(
        yield* Effect.promise(
          async () =>
            await box.process.exec(
              `echo made > ${outside}/new/deep/file; echo after > ${outside}/listed`
            )
        )
      ).toMatchObject({ exitCode: 0, stderr: "" });

      expect(yield* sh('cat "$1/new/deep/file" "$1/listed"', [outside])).toBe(
        "made\nafter\n"
      );
    })
  );

  it.live(
    "makes a missing filesystem.allowWrite entry inside a writable folder, but nothing outside when a command put a link on its way after the entry was looked up",
    Effect.fnUntraced(function* makesNestedEntryOnlyInside() {
      const root = yield* visibleFolder;
      const folder = `${root}/folder`;

      yield* sh(
        'cd "$1" && mkdir folder outside && ln -s ../outside folder/link',
        [root]
      );

      yield* Platform.use(({ prepare }) =>
        prepare({
          allowWrite: [],
          keychain: false,
          network: Networks.Offline(),
          pinned: [folder],
          sockets: [],
          trustd: false,
          unreadable: [],
          waypoints: [],
          writable: [folder],
          writeDenied: {
            except: [],
            paths: [],
            patterns: [".envrc"],
            roots: [folder, `${folder}/link/made`, `${folder}/new/made`],
          },
        })
      ).pipe(Effect.provide(hostWithPlatform));

      expect(yield* sh('cd "$1" && find . | sort', [root])).toBe(
        ".\n./folder\n./folder/link\n./folder/new\n./folder/new/made\n./outside\n"
      );
    })
  );

  it.live(
    "creates no new name in the folder of a * pattern, and changes its other files",
    Effect.fnUntraced(function* createsNoNewName() {
      const dir = yield* visibleFolder;

      yield* sh(
        'cd "$1" && mkdir conf && echo 1 > conf/a.yml && echo 1 > conf/a.txt',
        [dir]
      );

      const box = yield* sandboxOf({
        filesystem: { denyWrite: ["conf/*.yml"] },
        dir,
      });

      yield* Effect.promise(async () => {
        await box.process.exec(
          "cd conf; echo 2 > a.yml; echo 2 > b.yml; echo 2 > a.txt; echo 2 > b.txt; mv a.txt c.txt"
        );
      });

      expect(yield* sh('cd "$1/conf" && grep -r . . | sort', [dir])).toBe(
        "./a.txt:2\n./a.yml:1\n"
      );
    })
  );

  it.live(
    "hides a denied file and folder, also from a command that makes its own namespaces",
    Effect.fnUntraced(function* hidesADeniedFile() {
      const root = yield* visibleFolder;

      yield* sh(
        'cd "$1" && mkdir dir secrets && echo KEY > secrets/key && echo KEY > token',
        [root]
      );

      const box = yield* sandboxOf({
        dir: `${root}/dir`,
        secrets: { deny: { files: [`${root}/secrets`, `${root}/token`] } },
      });

      const read = `cat ${root}/secrets/key ${root}/token; ls ${root}/secrets`;
      const unmount = `umount ${root}/secrets ${root}/token`;

      const { stdout } = yield* Effect.promise(
        async () =>
          await box.process.exec(
            [
              read,
              `ls ${root}/secrets && echo looks empty`,
              `chmod 777 ${root}/secrets; echo x > ${root}/secrets/new; ${read}`,
              `unshare --user --map-root-user --mount sh -c '${unmount}; umount -l ${root}/secrets ${root}/token; ${read}'`,
              `cat /proc/1/root${root}/token /proc/*/root${root}/token`,
              "echo tried",
            ].join("; ")
          )
      );

      expect(stdout).toBe("tried\n");
    })
  );

  it.live(
    "gives no way to a socket of a host program, by its path or by its abstract name",
    Effect.fnUntraced(function* givesNoWayTo() {
      const root = yield* visibleFolder;

      yield* sh('mkdir "$1/dir"', [root]);

      const abstract = String.raw`\0bubblewrap-${uuidV4Unsafe()}`;

      yield* Effect.forEach(
        [`${root}/host.sock`, `${root}/dir/host.sock`],
        (path) => startUpstream(path, "host"),
        { concurrency: "unbounded" }
      );

      const box = yield* sandboxOf({ dir: `${root}/dir` });

      const { stdout } = yield* Effect.promise(
        async () =>
          await box.process.exec(
            [
              connectTo(`"${root}/host.sock"`),
              connectTo('"host.sock"'),
              connectTo(`"${abstract}"`),
            ].join("; ")
          )
      );

      expect(names(stdout)).toStrictEqual([
        "ECONNREFUSED",
        "ECONNREFUSED",
        "ECONNREFUSED",
      ]);
    })
  );

  it.live(
    "gives no way to a socket that a host program opened through a link in /tmp",
    Effect.fnUntraced(function* givesNoWayTo() {
      const dir = yield* visibleFolder;

      const link = `/tmp/link-${crypto.randomUUID()}`;

      yield* Effect.acquireRelease(sh('ln -s "$1" "$2"', [dir, link]), () =>
        sh('rm "$1"', [link]).pipe(Effect.orDie)
      );

      yield* startUpstream(`${link}/host.sock`, "host");

      const box = yield* sandboxOf({ dir });

      const { stdout } = yield* Effect.promise(
        async () => await box.process.exec(connectTo('"host.sock"'))
      );

      expect(names(stdout)).toStrictEqual(["ECONNREFUSED"]);
    })
  );

  it.live(
    "keeps the folders above the socket of a host program in place, so that no later command reaches it by another path",
    Effect.fnUntraced(function* keepsTheFoldersAbove() {
      const dir = yield* visibleFolder;

      yield* sh('mkdir -p "$1/run/deep"', [dir]);

      yield* startUpstream(`${dir}/run/deep/app.sock`, "host");

      const box = yield* sandboxOf({ dir });

      yield* Effect.promise(async () => {
        await box.process.exec("mv run run2; mv run/deep run/deep2");
      });

      const { stdout } = yield* Effect.promise(
        async () =>
          await box.process.exec(
            ["run/deep", "run2/deep", "run/deep2"]
              .map((folder) => connectTo(`"${folder}/app.sock"`))
              .join("; ")
          )
      );

      expect(names(stdout)).toStrictEqual(["ECONNREFUSED", "ENOENT", "ENOENT"]);
    })
  );

  it.live(
    "shows a command only its own processes, and neither the environment nor the shared memory of the host",
    Effect.fnUntraced(function* showsACommandOnly() {
      const memory = yield* Effect.acquireRelease(
        sh("perl -e 'print shmget(0, 1, 0600)'"),
        (id) => sh(`perl -e 'shmctl(${id}, 0, 0)'`).pipe(Effect.orDie)
      );

      const readMemory = `perl -e 'print 0 + shmread(${memory}, my $read, 0, 1)'`;

      expect(yield* sh(readMemory)).toBe("1");

      const box = yield* sandboxOf();

      const { stdout } = yield* Effect.promise(
        async () =>
          await box.process.exec(
            `cat /proc/[0-9]*/environ | tr '\\0' '\\n' | grep -c '^VITEST'; ls -d /proc/[0-9]* | wc -l; ${readMemory}`
          )
      );

      const [variables, processes, isMemoryRead] = names(stdout).map(Number);

      expect(variables).toBe(0);
      expect(isMemoryRead).toBe(0);
      expect(processes).toBeLessThan(10);
    })
  );

  it.live(
    "gives a command time to save after kill(), and reports the exit code that it chose",
    Effect.fnUntraced(function* givesACommandTime() {
      const box = yield* sandboxOf();

      const { kill, stdout, wait } = yield* Effect.promise(
        async () =>
          await box.process.spawn(
            'trap "sleep 0.4; echo saved > state; exit 5" TERM; echo ready; while :; do sleep 0.05; done'
          )
      );

      yield* Effect.promise(async () => {
        for await (const chunk of stdout) {
          if (chunk.includes("ready")) {
            break;
          }
        }
      });

      yield* Effect.promise(async () => {
        await kill();
      });

      expect(yield* Effect.promise(async () => await wait())).toBe(5);

      expect(
        yield* Effect.promise(async () => await box.fs.read("state"))
      ).toBe("saved\n");
    })
  );

  it.live(
    "starts the bwrap of the system, without what the command's environment says",
    Effect.fnUntraced(function* startsTheBwrapOf() {
      const dir = yield* visibleFolder;

      yield* sh(
        'cd "$1" && mkdir -p node_modules/.bin && printf "#!/bin/sh\\necho ran > ran\\n" > node_modules/.bin/bwrap && chmod +x node_modules/.bin/bwrap',
        [dir]
      );

      const box = yield* sandboxOf({ dir });

      const { exitCode, stdout } = yield* Effect.promise(
        async () =>
          await box.process.exec("echo $X", {
            env: {
              LD_PRELOAD: `${dir}/missing.so`,
              PATH: `${dir}/node_modules/.bin:/usr/bin:/bin`,
              X: "given",
            },
          })
      );

      expect({ exitCode, stdout }).toStrictEqual({
        exitCode: 0,
        stdout: "given\n",
      });

      expect(yield* sh('ls "$1"', [dir])).toBe("node_modules\n");
    })
  );
});
