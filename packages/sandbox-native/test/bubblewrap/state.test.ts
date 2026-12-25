import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { bubblewrapSandbox } from "../../src/Bubblewrap.ts";
import { quote } from "../native.test-utils.ts";
import { isLinux } from "../platform.test-utils.ts";
import { destroyWhenScopeCloses, eventually } from "../sandbox.test-utils.ts";
import {
  connectTo,
  mountAgain,
  outcomeOf,
  providerIn,
  sandboxOf,
  sh,
  stdoutOf,
  visibleFolder,
} from "./linux.test-utils.ts";

const readOnly = { capabilities: { fileWrite: "deny" } } as const;

const recordIn = (state: string, id: string) =>
  `${state}/tanstack-ai-sandbox-native/${id.slice(id.lastIndexOf("/") + 1)}.json`;

describe.skipIf(!isLinux)("the folder that holds the records on Linux", () => {
  it.live(
    "is no way to a wider policy when a link in a folder that commands may write leads to it",
    Effect.fnUntraced(function* isNoWayTo() {
      const world = yield* visibleFolder;

      yield* sh(
        'cd "$1" && mkdir real open boxes && ln -s ../real open/state',
        [world]
      );

      const state = `${world}/open/state`;

      const options = {
        baseDir: `${world}/boxes`,
        filesystem: { allowWrite: [`${world}/open`] },
      };

      const written = Effect.gen(function* attack() {
        const box = yield* destroyWhenScopeCloses(
          async () =>
            await providerIn(state, options).create({ policy: readOnly })
        );

        const record = recordIn(state, box.id);
        const recorded = yield* sh('cat "$1"', [record]);

        const forged = recorded.replace(
          '"writeWorkspace":false',
          '"writeWorkspace":true'
        );

        yield* Effect.promise(
          async () =>
            await box.process.exec(
              `rm ${state}; mkdir -p "$(dirname ${record})"; printf %s ${quote(forged)} > ${record}`
            )
        );

        const resumed = yield* destroyWhenScopeCloses(
          async () => await providerIn(state, options).resume({ id: box.id })
        );

        const result = yield* Effect.promise(
          async () =>
            await resumed?.process.exec("echo 1 > file && echo written")
        );

        return result?.stdout ?? "";
      });

      expect(
        yield* written.pipe(
          Effect.catchDefect((error) => Effect.succeed(String(error)))
        )
      ).toContain(`leads through the symbolic link "${state}"`);
    })
  );

  it.live(
    "names XDG_STATE_HOME when it lies behind a link that a command could replace",
    Effect.fnUntraced(function* namesTheVariable() {
      const world = yield* visibleFolder;

      yield* sh('cd "$1" && mkdir real open && ln -s ../real open/state', [
        world,
      ]);

      const state = `${world}/open/state`;

      const refused = yield* outcomeOf(async () => {
        const box = await providerIn(state, {
          filesystem: { allowWrite: [`${world}/open`] },
        }).create({});

        await box.destroy();
      });

      expect(refused).toContain(state);

      expect(refused).toContain("XDG_STATE_HOME");
    })
  );

  it.live(
    "is closed to sandbox.fs when dir holds it, by its path and through a link that a command made",
    Effect.fnUntraced(function* isClosedToSandboxFs() {
      const world = yield* visibleFolder;

      yield* sh('mkdir -p "$1/dir/state" "$1/boxes"', [world]);

      const dir = `${world}/dir`;
      const state = `${dir}/state`;

      const box = yield* destroyWhenScopeCloses(
        async () =>
          await providerIn(state, { baseDir: `${world}/boxes`, dir }).create({})
      );

      const record = recordIn(state, box.id);
      const before = yield* sh('cat "$1"', [record]);

      yield* Effect.promise(
        async () => await box.process.exec(`ln -s ${record} planted`)
      );

      const outcomes = yield* Effect.all([
        outcomeOf(async () => await box.fs.read(record)),
        outcomeOf(async () => await box.fs.read("planted")),
        outcomeOf(async () => {
          await box.fs.write("planted", "forged");
        }),
        outcomeOf(async () => {
          await box.fs.write(record, "forged");
        }),
        outcomeOf(
          async () => await box.fs.list("state/tanstack-ai-sandbox-native")
        ),
        outcomeOf(async () => {
          await box.fs.rename("state", "moved");
        }),
      ]);

      expect({
        after: yield* sh('cat "$1"', [record]),
        done: outcomes.filter((outcome) => outcome === "done"),
      }).toStrictEqual({ after: before, done: [] });
    })
  );

  it.live(
    "stays out of a fork when dir holds it",
    Effect.fnUntraced(function* staysOutOfA() {
      const world = yield* visibleFolder;

      yield* sh('mkdir -p "$1/dir/state" "$1/boxes"', [world]);

      const box = yield* destroyWhenScopeCloses(
        async () =>
          await providerIn(`${world}/dir/state`, {
            baseDir: `${world}/boxes`,
            dir: `${world}/dir`,
            fork: true,
          }).create({})
      );

      const forked = yield* destroyWhenScopeCloses(
        async () => await box.fork?.()
      );

      expect(
        yield* sh('cd "$1/workspace" && find . -name "*.json"', [
          forked?.id ?? "",
        ])
      ).toBe("");
    })
  );
});

describe.skipIf(!isLinux)("a record on Linux that cannot be read", () => {
  it.live(
    "hides the sandbox of a newer version from a command that may write its baseDir",
    Effect.fnUntraced(function* hidesTheSandboxOf() {
      const world = yield* visibleFolder;

      yield* sh('mkdir "$1/state" "$1/boxes"', [world]);

      const base = `${world}/boxes`;
      const state = `${world}/state`;

      const newer = yield* destroyWhenScopeCloses(
        async () => await providerIn(state, { baseDir: base }).create({})
      );

      const record = recordIn(state, newer.id);

      yield* sh(String.raw`sed -i 's/^{/{"later":1,/' "$1"`, [record]);

      const box = yield* destroyWhenScopeCloses(
        async () =>
          await providerIn(state, {
            filesystem: { allowWrite: [base] },
          }).create({})
      );

      yield* Effect.promise(
        async () =>
          await box.process.exec(`echo evil > ${newer.id}/workspace/file`)
      );

      expect(yield* sh('ls "$1/workspace"', [newer.id])).toBe("");
    })
  );

  it.live(
    "stops create() and destroy({ id }) with its name, and one that is gone does not",
    Effect.fnUntraced(function* stopsCreateAndDestroy() {
      const world = yield* visibleFolder;

      yield* sh('mkdir "$1/state" "$1/boxes"', [world]);

      const base = `${world}/boxes`;
      const state = `${world}/state`;

      const closed = yield* destroyWhenScopeCloses(
        async () => await providerIn(state, { baseDir: base }).create({})
      );

      const record = recordIn(state, closed.id);
      const options = { filesystem: { allowWrite: [base] } };

      yield* sh('ln -s missing "$1/tanstack-ai-sandbox-native/gone.json"', [
        state,
      ]);

      yield* destroyWhenScopeCloses(
        async () => await providerIn(state, options).create({})
      );

      yield* sh('chmod 000 "$1"', [record]);

      const outcomes = yield* Effect.all([
        outcomeOf(async () => {
          const box = await providerIn(state, options).create({});

          await box.destroy();
        }),
        outcomeOf(async () => {
          await providerIn(state, { baseDir: base }).destroy({
            id: closed.id,
          });
        }),
      ]).pipe(
        Effect.ensuring(sh('chmod 600 "$1"', [record]).pipe(Effect.orDie))
      );

      expect(outcomes).toStrictEqual([
        expect.stringContaining(record),
        expect.stringContaining(record),
      ]);
    })
  );
});

const serve =
  "use IO::Socket::UNIX; my $server = IO::Socket::UNIX->new(Local => $ARGV[0], Listen => 9) or die; while (my $client = $server->accept) { print $client q(reached); close $client }";

describe.skipIf(!isLinux)(
  "a sandbox on Linux whose baseDir commands see",
  () => {
    it.live(
      "lets no command of another sandbox connect to a socket in its folders",
      Effect.fnUntraced(function* letsNoCommandOf() {
        const baseDir = yield* visibleFolder;

        const [server, box] = yield* Effect.all([
          sandboxOf({ baseDir }),
          sandboxOf({ baseDir }),
        ]);

        const sockets = ["home", "tmp", "workspace"].map(
          (folder) => `${server.id}/${folder}/socket`
        );

        yield* Effect.promise(
          async () =>
            await server.process.spawn(
              `for at in ${sockets.join(" ")}; do perl -e '${serve}' $at & done; wait`
            )
        );

        expect(
          yield* eventually(
            sh('for at; do [ -S "$at" ] || exit 0; done; echo yes', sockets),
            (seen) => seen === "yes\n",
            "2 seconds"
          )
        ).toBe("yes\n");

        const { stdout } = yield* Effect.promise(
          async () => await box.process.exec(connectTo(sockets))
        );

        expect(stdout).not.toContain("reached");
      })
    );

    it.live(
      "still works as the dir of another sandbox",
      Effect.fnUntraced(function* stillWorksAsThe() {
        const baseDir = yield* visibleFolder;
        const first = yield* sandboxOf({ baseDir });

        yield* Effect.promise(async () => {
          await first.fs.write("file", "first");
        });

        const second = yield* sandboxOf({
          baseDir,
          dir: `${first.id}/workspace`,
        });

        const { stdout } = yield* Effect.promise(
          async () => await second.process.exec("cat file")
        );

        expect(stdout).toBe("first");
      })
    );

    it.live.each([
      { dir: "workspace", name: "the workspace" },
      { dir: "workspace/sub", name: "a folder in the workspace" },
    ])(
      "shows nothing but dir when dir is $name and an allowWrite entry holds the whole sandbox",
      Effect.fnUntraced(function* showsOnlyDir({ dir }) {
        const world = yield* visibleFolder;
        const first = yield* sandboxOf({ baseDir: `${world}/boxes` });

        yield* sh(
          'mkdir -p "$1/$2" && echo mine | tee "$1/$2/file" "$1/$2/kept" > "$1/home/secret"',
          [first.id, dir]
        );

        const second = yield* sandboxOf({
          dir: `${first.id}/${dir}`,
          filesystem: { allowWrite: [world], denyWrite: ["kept"] },
          secrets: { deny: { files: [`${first.id}/home/secret`] } },
        });

        const { stdout } = yield* Effect.promise(
          async () =>
            await second.process.exec(
              `cat file; echo new > made; echo evil > kept; cd ${first.id}; ls; cat home/secret; echo evil > home/made; echo evil > made; mv workspace moved; echo ran`
            )
        );

        const viaFs = yield* Effect.promise(
          async () => await second.fs.read("made")
        );

        expect({
          stdout,
          viaFs,
          files: yield* sh(
            'cd "$1" && ls && ls home && cat home/secret "$2/kept"',
            [first.id, dir]
          ),
        }).toStrictEqual({
          files: "home\ntmp\nworkspace\nLibrary\nsecret\nmine\nmine\n",
          stdout: "mine\nworkspace\nran\n",
          viaFs: "new\n",
        });
      })
    );

    it.live(
      "lets no command read a second mount of a folder inside another sandbox, but what is mounted into that sandbox",
      Effect.fnUntraced(function* letsNoCommandRead() {
        const world = yield* visibleFolder;

        yield* sh(
          'cd "$1" && mkdir boxes shared && echo shared > shared/file',
          [world]
        );

        const [first, box] = yield* Effect.all([
          sandboxOf({ baseDir: `${world}/boxes` }),
          sandboxOf({ baseDir: `${world}/boxes` }),
        ]);

        yield* Effect.promise(async () => {
          await first.fs.write("file", "first");
        });

        const workspace = `${first.id}/workspace`;
        const seconds = [`${world}/again`, `${world}/closed/again`];

        yield* Effect.all(seconds.map((at) => mountAgain(workspace, at)));

        yield* mountAgain(`${world}/shared`, `${workspace}/shared`);

        yield* sh('sudo -n chown 0:0 "$1" && sudo -n chmod 711 "$1"', [
          `${world}/closed`,
        ]);

        const { stdout } = yield* Effect.promise(
          async () =>
            await box.process.exec(
              `for at in ${seconds.join(" ")}; do cat $at/file; done; cat ${world}/shared/file`
            )
        );

        expect(stdout).toBe("shared\n");
      })
    );

    it.live(
      "stays out of reach when a command closes the baseDir for the next command",
      Effect.fnUntraced(function* staysOutOfReach() {
        const world = yield* visibleFolder;

        yield* sh('mkdir -p "$1/open/boxes"', [world]);

        const baseDir = `${world}/open/boxes`;
        const first = yield* sandboxOf({ baseDir });

        const box = yield* sandboxOf({
          filesystem: { allowWrite: [`${world}/open`] },
        });

        yield* Effect.promise(
          async () => await box.process.exec(`chmod 000 ${baseDir}`)
        );

        const { stdout } = yield* Effect.promise(
          async () =>
            await box.process.exec(
              `chmod 700 ${baseDir}; echo evil > ${first.id}/workspace/file; echo ran`
            )
        );

        yield* sh('chmod 700 "$1"', [baseDir]);

        expect({
          files: yield* sh('ls "$1/workspace"', [first.id]),
          stdout,
        }).toStrictEqual({ files: "", stdout: "ran\n" });
      })
    );

    it.live.each([
      { at: "outside", name: "a folder that no command may write" },
      { at: "area", name: "a folder that the command may write" },
    ])(
      "stays out of reach, and keeps no later sandbox from starting, when its baseDir is replaced with a link to where it now lies in $name, with the mode 000",
      Effect.fnUntraced(function* staysBehindLink({ at }) {
        const world = yield* visibleFolder;
        const area = `${world}/area`;
        const closed = `${world}/${at}/closed`;

        yield* sh('mkdir "$1/area" "$1/outside"', [world]);

        const first = yield* sandboxOf({ baseDir: `${area}/boxes` });

        yield* Effect.acquireRelease(
          sh('mv "$1" "$2" && ln -s "$2" "$1" && chmod 000 "$2"', [
            `${area}/boxes`,
            closed,
          ]),
          () =>
            sh('chmod 700 "$2" && rm "$1" && mv "$2" "$1"', [
              `${area}/boxes`,
              closed,
            ]).pipe(Effect.orDie)
        );

        const box = yield* sandboxOf({ filesystem: { allowWrite: [area] } });

        const { stdout } = yield* Effect.promise(
          async () =>
            await box.process.exec(
              `chmod 700 ${closed}; echo evil > ${first.id}/workspace/file; echo ran`
            )
        );

        yield* sh('chmod 700 "$1"', [closed]);

        expect({
          files: yield* sh('ls "$1/workspace"', [first.id]),
          stdout,
        }).toStrictEqual({ files: "", stdout: "ran\n" });
      })
    );

    it.live(
      "keeps create() from starting when its baseDir leads through a link in a closed folder, which hides where the sandbox lies",
      Effect.fnUntraced(function* refusesUnseenLink() {
        const world = yield* visibleFolder;
        const area = `${world}/area`;

        yield* sh('mkdir -p "$1/closed"', [area]);

        const first = yield* sandboxOf({ baseDir: `${area}/boxes` });

        yield* Effect.acquireRelease(
          sh(
            'cd "$1" && mv boxes moved && ln -s ../moved closed/link && ln -s closed/link boxes && chmod 000 closed',
            [area]
          ),
          () =>
            sh('cd "$1" && chmod 700 closed && rm boxes && mv moved boxes', [
              area,
            ]).pipe(Effect.orDie)
        );

        const answer = yield* stdoutOf(async () => {
          const box = await bubblewrapSandbox({
            filesystem: { allowWrite: [area] },
          }).create({});

          const result = await box.process.exec(
            `echo evil > ${area}/moved/${first.id.slice(first.id.lastIndexOf("/") + 1)}/workspace/file; echo ran`
          );

          await box.destroy();

          return result;
        });

        expect(answer).not.toBe("ran\n");
        expect(yield* sh('ls "$1"/moved/*/workspace', [area])).toBe("");
      })
    );

    it.live.each([
      { name: "a link", put: "ln -s ../stolen" },
      { name: "a file", put: "touch" },
      { name: "a named pipe", put: "mkfifo" },
    ])(
      "keeps no later sandbox from starting when a command puts $name in its place",
      Effect.fnUntraced(function* keepsNoLaterSandbox({ put }) {
        const world = yield* visibleFolder;
        const baseDir = `${world}/boxes`;

        const attacker = yield* sandboxOf({
          baseDir,
          filesystem: { allowWrite: [world] },
        });

        yield* Effect.promise(
          async () =>
            await attacker.process.spawn(
              `cd ${world}; until [ -e go ]; do sleep 0.02; done; at=$(cat other); mv $at stolen; ${put} $at; touch done`
            )
        );

        const { id } = yield* sandboxOf({ baseDir });

        yield* sh('echo "$2" > "$1/other" && touch "$1/go"', [world, id]);

        yield* eventually(
          sh('ls "$1"', [world]),
          (names) => names.includes("done\n"),
          "3 seconds"
        );

        const boxes = yield* Effect.all([
          sandboxOf(),
          sandboxOf({ filesystem: { allowWrite: [world] } }),
        ]);

        const ran = yield* Effect.promise(
          async () =>
            await Promise.all(
              boxes.map(async ({ process }) => await process.exec("echo ran"))
            )
        );

        expect(ran.map(({ stdout }) => stdout)).toStrictEqual([
          "ran\n",
          "ran\n",
        ]);
      })
    );

    it.live(
      "lets no command read a file of it that is mounted at a second place, and keeps no sandbox from starting",
      Effect.fnUntraced(function* hidesMountedFile() {
        const world = yield* visibleFolder;
        const first = yield* sandboxOf({ baseDir: `${world}/boxes` });
        const again = `${world}/again`;

        yield* Effect.promise(async () => {
          await first.fs.write("file", "first");
        });

        yield* Effect.acquireRelease(
          sh('touch "$2" && sudo -n mount --bind "$1" "$2"', [
            `${first.id}/workspace/file`,
            again,
          ]),
          () => sh('sudo -n umount "$1"', [again]).pipe(Effect.orDie)
        );

        const box = yield* sandboxOf();

        const { stdout } = yield* Effect.promise(
          async () => await box.process.exec(`cat ${again}; echo ran`)
        );

        expect(stdout).toBe("ran\n");
      })
    );

    it.live(
      "still runs commands when a file stands where the baseDir of another sandbox was",
      Effect.fnUntraced(function* stillRunsCommandsWhen() {
        const world = yield* visibleFolder;

        yield* sh('mkdir "$1/boxes"', [world]);

        yield* sandboxOf({ baseDir: `${world}/boxes` });

        yield* Effect.acquireRelease(
          sh('cd "$1" && mv boxes moved && touch boxes', [world]),
          () =>
            sh('cd "$1" && rm boxes && mv moved boxes', [world]).pipe(
              Effect.orDie
            )
        );

        const box = yield* sandboxOf({ baseDir: world });

        const { stdout } = yield* Effect.promise(
          async () => await box.process.exec("echo ran")
        );

        expect(stdout).toBe("ran\n");
      })
    );
  }
);
