import { describe, expect, it } from "@effect/vitest";
import type { SandboxHandle, SpawnHandle } from "@tanstack/ai-sandbox";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { identity } from "effect/Function";

import { bubblewrapSandbox } from "../../src/Bubblewrap.ts";
import { isLinux } from "../platform.test-utils.ts";
import { eventually, onHost, readAll } from "../sandbox.test-utils.ts";
import {
  connectTo,
  listenOn,
  sandboxOf,
  sh,
  visibleFolder,
} from "./linux.test-utils.ts";

const untilGo = (file: string, then: string) =>
  `echo started > ${file}.started; while [ ! -e ${file} ]; do sleep 0.02; done; ${then}`;

const exists = Effect.fnUntraced(function* exists(path: string) {
  return (yield* sh('[ -e "$1" ] && echo yes', [path])) === "yes\n";
});

describe.skipIf(!isLinux)("a limit of bubblewrapSandbox()", () => {
  it.live(
    "is that the rules of a command cover what exists when it starts: it reaches a sandbox and a socket made later, and the next command does not",
    Effect.fnUntraced(function* isThatTheRules() {
      const base = yield* visibleFolder;

      const first = yield* sandboxOf({
        filesystem: { allowWrite: [base] },
        baseDir: base,
      });

      const { stdout, wait } = yield* Effect.promise(
        async () =>
          await first.process.spawn(
            untilGo(
              "go",
              'echo early > "$(cat target)/workspace/file"; echo $?'
            )
          )
      );

      expect(
        yield* eventually(
          exists(`${first.id}/workspace/go.started`),
          identity,
          "1 second"
        )
      ).toBeTruthy();

      const second = yield* sandboxOf({ baseDir: base });

      yield* Effect.promise(async () => {
        await first.fs.write("target", second.id);
      });

      yield* Effect.promise(async () => {
        await first.fs.write("go", "");
      });

      expect(yield* readAll(stdout)).toBe("0\n");

      yield* Effect.promise(async () => {
        await wait();
      });

      expect(
        yield* Effect.promise(async () => await second.fs.read("file"))
      ).toBe("early\n");

      const later = yield* Effect.promise(
        async () =>
          await first.process.exec(`echo late > ${second.id}/workspace/file`)
      );

      expect(later.exitCode).not.toBe(0);

      expect(
        yield* Effect.promise(async () => await second.fs.read("file"))
      ).toBe("early\n");
    })
  );

  it.live(
    "is that an empty folder stands on the host for a denied path while a command runs",
    Effect.fnUntraced(function* isThatAnEmpty() {
      const dir = yield* visibleFolder;

      const box = yield* sandboxOf({
        filesystem: { denyWrite: [".vscode/settings.json"] },
        dir,
      });

      const { wait } = yield* Effect.promise(
        async () => await box.process.spawn(untilGo("go", ":"))
      );

      expect(
        yield* eventually(exists(`${dir}/go.started`), identity, "1 second")
      ).toBeTruthy();

      const during = yield* exists(`${dir}/.vscode`);

      yield* Effect.promise(async () => {
        await box.fs.write("go", "");
      });

      yield* Effect.promise(async () => {
        await wait();
      });

      expect({ after: yield* exists(`${dir}/.vscode`), during }).toStrictEqual({
        after: false,
        during: true,
      });
    })
  );

  it.live.each<{
    readonly end: (
      box: SandboxHandle,
      spawned: SpawnHandle,
      controller: AbortController
    ) => Promise<void>;
    readonly ending: string;
    readonly script: string;
  }>([
    {
      end: async (box) => {
        await box.fs.write("go", "");
      },
      ending: "an exit",
      script: ":",
    },
    {
      end: async (_box, { kill }) => {
        await kill();
      },
      ending: "kill()",
      script: "sleep 60",
    },
    {
      end: async (_box, _spawned, controller) => {
        controller.abort();

        await Promise.resolve();
      },
      ending: "an abort",
      script: "sleep 60",
    },
    {
      end: async (box) => {
        void box.destroy();

        await Promise.resolve();
      },
      ending: "destroy()",
      script: "sleep 60",
    },
  ])(
    "is that the empty folder for a denied path is gone once wait() returns after $ending",
    Effect.fnUntraced(function* isThatTheEmpty({ end, script }) {
      const dir = yield* visibleFolder;

      const box = yield* sandboxOf({
        filesystem: { denyWrite: [".vscode/settings.json"] },
        dir,
      });

      const controller = new AbortController();

      const spawned = yield* Effect.promise(
        async () =>
          await box.process.spawn(untilGo("go", script), {
            signal: controller.signal,
          })
      );

      expect(
        yield* eventually(exists(`${dir}/go.started`), identity, "1 second")
      ).toBeTruthy();

      const ended = spawned.wait();

      yield* Effect.promise(async () => {
        await end(box, spawned, controller);
      });

      yield* Effect.promise(async () => {
        await ended;
      });

      const left = yield* onHost(
        FileSystem.FileSystem.pipe(
          Effect.flatMap((fs) => fs.exists(`${dir}/.vscode`))
        )
      );

      expect(left).toBeFalsy();
    })
  );

  it.live(
    "is that every command has its own /tmp and loopback, while $TMPDIR stays",
    Effect.fnUntraced(function* isThatEveryCommand() {
      const box = yield* sandboxOf();

      yield* Effect.promise(async () => {
        await box.process.exec('echo 1 > /tmp/own; echo 1 > "$TMPDIR/kept"');
      });

      const { stdout } = yield* Effect.promise(
        async () => await box.process.exec('ls -d /tmp/own; ls "$TMPDIR"')
      );

      expect(stdout).toBe("kept\n");
    })
  );

  it.live(
    "is that a hard link into a folder above a denied path fails, and mv copies there",
    Effect.fnUntraced(function* isThatAHard() {
      const dir = yield* visibleFolder;

      yield* sh('cd "$1" && mkdir -p .github/workflows && echo text > file', [
        dir,
      ]);

      const box = yield* sandboxOf({
        filesystem: { denyWrite: [".github/workflows"] },
        dir,
      });

      const { stderr, stdout } = yield* Effect.promise(
        async () =>
          await box.process.exec(
            "ln file .github/linked; mv file .github/moved && cat .github/moved"
          )
      );

      expect(stderr).toContain("Invalid cross-device link");
      expect(stdout).toBe("text\n");
    })
  );

  it.live(
    "is that a rule names a path in its exact case",
    Effect.fnUntraced(function* isThatARule() {
      const box = yield* sandboxOf({
        dir: yield* visibleFolder,
        filesystem: { denyWrite: [".envrc"] },
      });

      const { stdout } = yield* Effect.promise(
        async () =>
          await box.process.exec(
            "echo 1 > .envrc || echo denied; echo 1 > .ENVRC && echo written"
          )
      );

      expect(stdout).toBe("denied\nwritten\n");
    })
  );

  it.live.each([
    { name: "filesystem.denyWrite", rule: "denyWrite" },
    { name: "secrets.deny.files", rule: "secret" },
  ])(
    "is that a path of $name through a link in dir is refused, and the error names the link",
    Effect.fnUntraced(function* isThatAPath({ rule }) {
      const dir = yield* visibleFolder;

      yield* sh('cd "$1" && mkdir real && ln -s real link', [dir]);

      const create = bubblewrapSandbox({
        dir,
        filesystem: { denyWrite: rule === "denyWrite" ? ["link/key"] : [] },
        secrets: {
          deny: { files: rule === "secret" ? [`${dir}/link/key`] : [] },
        },
      }).create({});

      yield* Effect.promise(async () => {
        await expect(create).rejects.toThrow(`${dir}/link`);
      });
    })
  );

  it.live.each<{
    readonly as?: string;
    readonly name: string;
    readonly path: (folder: string) => string;
    readonly socket: (folder: string) => string;
  }>([
    {
      name: "that its program bound by a relative path, because the system then does not tell where it is",
      path: () => "socket",
      socket: (folder) => `${folder}/socket`,
    },
    {
      name: "whose path is not valid UTF-8",
      path: (folder) => String.raw`"$(printf '${folder}/\377')"`,
      socket: (folder) => String.raw`"$(printf '${folder}/\377')"`,
    },
    {
      as: "sudo -n unshare --net",
      name: "of a program in another network namespace",
      path: (folder) => `${folder}/socket`,
      socket: (folder) => `${folder}/socket`,
    },
    {
      as: "sudo -n",
      name: "that its program opened through a link in a folder that the user may not enter",
      path: (folder) => `${folder}/closed/link/socket`,
      socket: (folder) => `${folder}/socket`,
    },
  ])(
    "is that a command reaches a host socket $name",
    Effect.fnUntraced(function* isThatACommand({ as, path, socket }) {
      const root = yield* visibleFolder;

      yield* sh(
        'cd "$1" && mkdir closed && ln -s .. closed/link && sudo -n chown 0:0 closed && sudo -n chmod 700 closed',
        [root]
      );

      const answers = yield* listenOn([path(root)], { as, from: root });

      const box = yield* sandboxOf();

      const { stdout } = yield* Effect.promise(
        async () => await box.process.exec(connectTo([socket(root)]))
      );

      expect(yield* answers).toBe("host");

      expect(stdout).toBe("host");
    })
  );

  it.live(
    "is that a command writes into a named pipe of a host program, also in filesystem.denyWrite, but not into one in secrets.deny.files",
    Effect.fnUntraced(function* isThatACommand() {
      const root = yield* visibleFolder;

      yield* sh('cd "$1" && mkfifo open unwritable secret', [root]);

      const box = yield* sandboxOf({
        filesystem: { denyWrite: [`${root}/unwritable`] },
        secrets: { deny: { files: [`${root}/secret`] } },
      });

      const pipes = ["open", "unwritable", "secret"];

      const reading = yield* Effect.forkScoped(
        sh(
          'cd "$1" && shift && for pipe; do timeout 3 cat "$pipe"; done; echo end',
          [root, ...pipes]
        )
      );

      yield* Effect.promise(
        async () =>
          await box.process.exec(
            pipes
              .map((pipe) => `timeout 2 sh -c 'echo ${pipe} > ${root}/${pipe}'`)
              .join("; ")
          )
      );

      expect(yield* Fiber.join(reading)).toBe("open\nunwritable\nend\n");
    })
  );

  it("is that denyWrite takes no * directly in dir, and the error asks for the file names", () => {
    expect(() =>
      bubblewrapSandbox({ filesystem: { denyWrite: [".env*"] } })
    ).toThrow(/\.env\*.*name/su);
  });
});
