import { describe, expect, it } from "@effect/vitest";
import { uuidV4Unsafe } from "effect/crypto/SecureRandom";

import { isLinux } from "../platform.test-utils.ts";
import { startUpstream } from "../sandbox.test-utils.ts";
import { sandboxOf, sh, visibleFolder } from "./linux.test-utils.ts";

const mayFail = (step: string) => `${step} 2>/dev/null`;

const names = (text: string) => text.split("\n").filter(Boolean);

const connectTo = (path: string) =>
  `node -e 'require("node:net").connect(${path}).on("connect", () => { console.log("reached"); process.exit(); }).on("error", (error) => console.log(error.code))'`;

describe.skipIf(!isLinux)("the promises of bubblewrapSandbox()", () => {
  it("keeps a denied path that does not exist away from the folder and from git, and leaves nothing when the command ends", async () => {
    const dir = await visibleFolder();

    await sh('cd "$1" && git init -q && mkdir .github && echo a > b', [dir]);

    const box = await sandboxOf({
      filesystem: { denyWrite: [".envrc", ".github/workflows"] },
      secrets: { deny: { files: [`${dir}/secrets/key`] } },
      dir,
    });

    const { stderr, stdout } = await box.process.exec(
      [
        "for path in .envrc .github/workflows secrets; do",
        '  echo evil > $path; echo evil > $path/x; rm -rf $path; mv $path "$TMPDIR"',
        mayFail("done"),
        "git status --porcelain --untracked-files=all",
        "git add -A && git diff --cached --name-only",
      ].join("\n")
    );

    expect(stderr).toBe("");
    expect(names(stdout)).toStrictEqual(["?? b", "b"]);

    await expect(
      sh('cd "$1" && find . -path ./.git -prune -o -print | sort', [dir])
    ).resolves.toBe(".\n./.github\n./b\n");
  });

  it("makes a missing filesystem.allowWrite entry as a folder, with the folders above it, and lets a command change a listed file", async () => {
    const outside = await visibleFolder();

    await sh('echo before > "$1/listed"', [outside]);

    const entries = [`${outside}/new/deep`, `${outside}/listed`];

    const box = await sandboxOf({ filesystem: { allowWrite: entries } });

    await expect(
      box.process.exec(
        `echo made > ${outside}/new/deep/file; echo after > ${outside}/listed`
      )
    ).resolves.toMatchObject({ exitCode: 0, stderr: "" });

    await expect(
      sh('cat "$1/new/deep/file" "$1/listed"', [outside])
    ).resolves.toBe("made\nafter\n");
  });

  it("creates no new name in the folder of a * pattern, and changes its other files", async () => {
    const dir = await visibleFolder();

    await sh(
      'cd "$1" && mkdir conf && echo 1 > conf/a.yml && echo 1 > conf/a.txt',
      [dir]
    );

    const box = await sandboxOf({
      filesystem: { denyWrite: ["conf/*.yml"] },
      dir,
    });

    await box.process.exec(
      "cd conf; echo 2 > a.yml; echo 2 > b.yml; echo 2 > a.txt; echo 2 > b.txt; mv a.txt c.txt"
    );

    await expect(sh('cd "$1/conf" && grep -r . . | sort', [dir])).resolves.toBe(
      "./a.txt:2\n./a.yml:1\n"
    );
  });

  it("hides a denied file and folder, also from a command that makes its own namespaces", async () => {
    const root = await visibleFolder();

    await sh(
      'cd "$1" && mkdir dir secrets && echo KEY > secrets/key && echo KEY > token',
      [root]
    );

    const box = await sandboxOf({
      dir: `${root}/dir`,
      secrets: { deny: { files: [`${root}/secrets`, `${root}/token`] } },
    });

    const read = `cat ${root}/secrets/key ${root}/token; ls ${root}/secrets`;
    const unmount = `umount ${root}/secrets ${root}/token`;

    const { stdout } = await box.process.exec(
      [
        read,
        `chmod 777 ${root}/secrets; ${read}`,
        `unshare --user --map-root-user --mount sh -c '${unmount}; umount -l ${root}/secrets ${root}/token; ${read}'`,
        `cat /proc/1/root${root}/token /proc/*/root${root}/token`,
        "echo tried",
      ].join("; ")
    );

    expect(stdout).toBe("tried\n");
  });

  it("gives no way to a socket of a host program, by its path or by its abstract name", async () => {
    const root = await visibleFolder();

    await sh('mkdir "$1/dir"', [root]);

    const abstract = String.raw`\0bubblewrap-${uuidV4Unsafe()}`;

    const upstreams = await Promise.all(
      [`${root}/host.sock`, `${root}/dir/host.sock`].map(
        async (path) => await startUpstream(path, "host")
      )
    );

    const box = await sandboxOf({ dir: `${root}/dir` });

    try {
      const { stdout } = await box.process.exec(
        [
          connectTo(`"${root}/host.sock"`),
          connectTo('"host.sock"'),
          connectTo(`"${abstract}"`),
        ].join("; ")
      );

      expect(names(stdout)).toStrictEqual([
        "ECONNREFUSED",
        "ECONNREFUSED",
        "ECONNREFUSED",
      ]);
    } finally {
      await Promise.all(
        upstreams.map(async (upstream) => {
          await upstream.close();
        })
      );
    }
  });

  it("gives no way to a socket that a host program opened through a link in /tmp", async () => {
    const dir = await visibleFolder();

    const link = `/tmp/link-${crypto.randomUUID()}`;

    await sh('ln -s "$1" "$2"', [dir, link]);

    const upstream = await startUpstream(`${link}/host.sock`, "host");

    const box = await sandboxOf({ dir });

    try {
      const { stdout } = await box.process.exec(connectTo('"host.sock"'));

      expect(names(stdout)).toStrictEqual(["ECONNREFUSED"]);
    } finally {
      await upstream.close();

      await sh('rm "$1"', [link]);
    }
  });

  it("keeps the folders above the socket of a host program in place, so that no later command reaches it by another path", async () => {
    const dir = await visibleFolder();

    await sh('mkdir -p "$1/run/deep"', [dir]);

    const upstream = await startUpstream(`${dir}/run/deep/app.sock`, "host");

    const box = await sandboxOf({ dir });

    try {
      await box.process.exec("mv run run2; mv run/deep run/deep2");

      const { stdout } = await box.process.exec(
        ["run/deep", "run2/deep", "run/deep2"]
          .map((folder) => connectTo(`"${folder}/app.sock"`))
          .join("; ")
      );

      expect(names(stdout)).toStrictEqual(["ECONNREFUSED", "ENOENT", "ENOENT"]);
    } finally {
      await upstream.close();
    }
  });

  it("shows a command only its own processes, and not the environment of the host", async () => {
    const box = await sandboxOf();

    const { stdout } = await box.process.exec(
      "cat /proc/[0-9]*/environ | tr '\\0' '\\n' | grep -c '^VITEST'; ls -d /proc/[0-9]* | wc -l"
    );

    const [variables, processes] = names(stdout).map(Number);

    expect(variables).toBe(0);
    expect(processes).toBeLessThan(10);
  });

  it("gives a command time to save after kill(), and reports the exit code that it chose", async () => {
    const box = await sandboxOf();

    const { kill, stdout, wait } = await box.process.spawn(
      'trap "sleep 0.4; echo saved > state; exit 5" TERM; echo ready; while :; do sleep 0.05; done'
    );

    for await (const chunk of stdout) {
      if (chunk.includes("ready")) {
        break;
      }
    }

    await kill();

    await expect(wait()).resolves.toBe(5);

    await expect(box.fs.read("state")).resolves.toBe("saved\n");
  });

  it("starts the bwrap of the system, without what the command's environment says", async () => {
    const dir = await visibleFolder();

    await sh(
      'cd "$1" && mkdir -p node_modules/.bin && printf "#!/bin/sh\\necho ran > ran\\n" > node_modules/.bin/bwrap && chmod +x node_modules/.bin/bwrap',
      [dir]
    );

    const box = await sandboxOf({ dir });

    const { exitCode, stdout } = await box.process.exec("echo $X", {
      env: {
        LD_PRELOAD: `${dir}/missing.so`,
        PATH: `${dir}/node_modules/.bin:/usr/bin:/bin`,
        X: "given",
      },
    });

    expect({ exitCode, stdout }).toStrictEqual({
      exitCode: 0,
      stdout: "given\n",
    });

    await expect(sh('ls "$1"', [dir])).resolves.toBe("node_modules\n");
  });
});
