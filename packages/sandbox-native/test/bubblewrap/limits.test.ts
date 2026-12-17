import { describe, expect, it } from "@effect/vitest";
import type { SandboxHandle, SpawnHandle } from "@tanstack/ai-sandbox";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { bubblewrapSandbox } from "../../src/Bubblewrap.ts";
import { isLinux } from "../platform.test-utils.ts";
import { onHost, readAll } from "../sandbox.test-utils.ts";
import { sandboxOf, sh, visibleFolder } from "./linux.test-utils.ts";

const untilGo = (file: string, then: string) =>
  `echo started > ${file}.started; while [ ! -e ${file} ]; do sleep 0.02; done; ${then}`;

const exists = async (path: string) =>
  (await sh('[ -e "$1" ] && echo yes', [path])) === "yes\n";

describe.skipIf(!isLinux)("a limit of bubblewrapSandbox()", () => {
  it("is that the rules of a command cover what exists when it starts: it reaches a sandbox and a socket made later, and the next command does not", async () => {
    const base = await visibleFolder();

    const first = await sandboxOf({
      filesystem: { allowWrite: [base] },
      baseDir: base,
    });

    const { stdout, wait } = await first.process.spawn(
      untilGo("go", 'echo early > "$(cat go)/workspace/file"; echo $?')
    );

    await expect
      .poll(async () => await exists(`${first.id}/workspace/go.started`))
      .toBe(true);

    const second = await sandboxOf({ baseDir: base });

    await first.fs.write("go", second.id);

    await expect(readAll(stdout)).resolves.toBe("0\n");

    await wait();

    await expect(second.fs.read("file")).resolves.toBe("early\n");

    const later = await first.process.exec(
      `echo late > ${second.id}/workspace/file`
    );

    expect(later.exitCode).not.toBe(0);

    await expect(second.fs.read("file")).resolves.toBe("early\n");
  });

  it("is that an empty folder stands on the host for a denied path while a command runs", async () => {
    const dir = await visibleFolder();

    const box = await sandboxOf({
      filesystem: { denyWrite: [".vscode/settings.json"] },
      dir,
    });

    const { wait } = await box.process.spawn(untilGo("go", ":"));

    await expect.poll(async () => await exists(`${dir}/go.started`)).toBe(true);

    const during = await exists(`${dir}/.vscode`);

    await box.fs.write("go", "");

    await wait();

    expect({ after: await exists(`${dir}/.vscode`), during }).toStrictEqual({
      after: false,
      during: true,
    });
  });

  it.each<{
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
    async ({ end, script }) => {
      const dir = await visibleFolder();

      const box = await sandboxOf({
        filesystem: { denyWrite: [".vscode/settings.json"] },
        dir,
      });

      const controller = new AbortController();

      const spawned = await box.process.spawn(untilGo("go", script), {
        signal: controller.signal,
      });

      await expect
        .poll(async () => await exists(`${dir}/go.started`))
        .toBe(true);

      const ended = spawned.wait();

      await end(box, spawned, controller);

      await ended;

      const left = await onHost(
        FileSystem.FileSystem.pipe(
          Effect.flatMap((fs) => fs.exists(`${dir}/.vscode`))
        )
      );

      expect(left).toBeFalsy();
    }
  );

  it("is that every command has its own /tmp and loopback, while $TMPDIR stays", async () => {
    const box = await sandboxOf();

    await box.process.exec('echo 1 > /tmp/own; echo 1 > "$TMPDIR/kept"');

    const { stdout } = await box.process.exec('ls -d /tmp/own; ls "$TMPDIR"');

    expect(stdout).toBe("kept\n");
  });

  it("is that a hard link into a folder above a denied path fails, and mv copies there", async () => {
    const dir = await visibleFolder();

    await sh('cd "$1" && mkdir -p .github/workflows && echo text > file', [
      dir,
    ]);

    const box = await sandboxOf({
      filesystem: { denyWrite: [".github/workflows"] },
      dir,
    });

    const { stderr, stdout } = await box.process.exec(
      "ln file .github/linked; mv file .github/moved && cat .github/moved"
    );

    expect(stderr).toContain("Invalid cross-device link");
    expect(stdout).toBe("text\n");
  });

  it("is that a rule names a path in its exact case", async () => {
    const box = await sandboxOf({
      dir: await visibleFolder(),
      filesystem: { denyWrite: [".envrc"] },
    });

    const { stdout } = await box.process.exec(
      "echo 1 > .envrc || echo denied; echo 1 > .ENVRC && echo written"
    );

    expect(stdout).toBe("denied\nwritten\n");
  });

  it.each([
    { name: "filesystem.denyWrite", rule: "denyWrite" },
    { name: "secrets.deny.files", rule: "secret" },
  ])(
    "is that a path of $name through a link in dir is refused, and the error names the link",
    async ({ rule }) => {
      const dir = await visibleFolder();

      await sh('cd "$1" && mkdir real && ln -s real link', [dir]);

      const create = bubblewrapSandbox({
        dir,
        filesystem: { denyWrite: rule === "denyWrite" ? ["link/key"] : [] },
        secrets: {
          deny: { files: rule === "secret" ? [`${dir}/link/key`] : [] },
        },
      }).create({});

      await expect(create).rejects.toThrow(`${dir}/link`);
    }
  );

  it("is that a command reaches a host socket that its program bound by a relative path, because the system then does not tell where it is", async () => {
    const root = await visibleFolder();

    await sh(
      `cd "$1" && (setsid perl -MIO::Socket::UNIX -e 'my $server = IO::Socket::UNIX->new(Local => "relative.sock", Listen => 1); alarm 4; while (my $client = $server->accept) { print $client "host" }' >/dev/null 2>&1 &) ; while [ ! -S relative.sock ]; do sleep 0.02; done`,
      [root]
    );

    const box = await sandboxOf();

    const { stdout } = await box.process.exec(
      `node -e 'require("node:net").connect("${root}/relative.sock").on("data", (text) => console.log(String(text))).on("error", (error) => console.log(error.code))'`
    );

    expect(stdout).toBe("host\n");
  });

  it("is that a command reaches a host socket whose path is not valid UTF-8", async () => {
    const root = await visibleFolder();

    const socket = String.raw`"$ARGV[0]/\xff"`;

    await sh(
      `(setsid perl -MIO::Socket::UNIX -e 'my $server = IO::Socket::UNIX->new(Local => ${socket}, Listen => 1); alarm 4; sleep' "$1" >/dev/null 2>&1 &) ; while [ -z "$(ls "$1")" ]; do sleep 0.02; done`,
      [root]
    );

    const box = await sandboxOf();

    const { stdout } = await box.process.exec(
      `perl -MIO::Socket::UNIX -e 'print IO::Socket::UNIX->new(Peer => ${socket}) ? "connected" : $!' ${root}`
    );

    expect(stdout).toBe("connected");
  });

  it("is that denyWrite takes no * directly in dir, and the error asks for the file names", () => {
    expect(() =>
      bubblewrapSandbox({ filesystem: { denyWrite: [".env*"] } })
    ).toThrow(/\.env\*.*name/su);
  });
});
