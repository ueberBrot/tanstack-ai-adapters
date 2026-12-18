import { describe, expect, it } from "@effect/vitest";
import { uuidV4Unsafe } from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { bubblewrapSandbox } from "../../src/Bubblewrap.ts";
import { quote } from "../native.test-utils.ts";
import { isLinux } from "../platform.test-utils.ts";
import {
  fileOf,
  plainHttpUrl,
  startUpstream,
  untilTestEnds,
} from "../sandbox.test-utils.ts";
import {
  connectTo,
  listenOn,
  sandboxOf,
  sh,
  visibleFolder,
} from "./linux.test-utils.ts";

const fixture = fileOf(
  new URL("../fixtures/bubblewrapHost.ts", import.meta.url)
);

interface HostCase {
  readonly as?: string;
  readonly command: string;
  readonly options?: object;
  readonly runtime?: string;
  readonly stateIn?: (folder: string) => string;
}

const inHost = async ({
  as = "",
  command,
  options = {},
  runtime = process.execPath,
  stateIn = (folder) => folder,
}: HostCase) => {
  const state = await visibleFolder();

  await sh('chmod 777 "$1"', [state]);

  const output = await sh(
    `${as} env XDG_STATE_HOME="$1" HOST_OPTIONS="$2" HOST_COMMAND="$3" "$4" "$5"`,
    [stateIn(state), JSON.stringify(options), command, runtime, fixture]
  );

  return {
    output: output.trim(),
    stateLeft: await sh(
      'sudo -n chown -R "$(id -u)" "$1"; cd "$1" && find . -type f -o -type s -o -name "proxy-*"',
      [state]
    ),
  };
};

const answer = (stdout: string) => ({
  output: JSON.stringify({ exitCode: 0, stderr: "", stdout }),
  stateLeft: "",
});

const exists = async (path: string) =>
  (await sh('[ -e "$1" ] && echo yes', [path])) === "yes\n";

const withSocketPathOf = (length: number) => (folder: string) => {
  const rest = "/é/tanstack-ai-sandbox-native/proxy-XXXXXX/socket";
  const missing = length - new TextEncoder().encode(folder + rest).length;

  return `${folder}/é${"x".repeat(missing)}`;
};

const withoutNamespaces =
  "sudo -n unshare --user --map-root-user sh -c 'echo 0 > /proc/sys/user/max_user_namespaces && exec \"$@\"' sh";

const ownUrls = ["8.8.4.4:8080", "8.8.4.5:8080", "[2606:4700::1]:8080"].map(
  (authority) => plainHttpUrl(authority)
);

const ownWebServer =
  'require("node:http").createServer((_, answer) => answer.end("reached")).listen(8080); setTimeout(process.exit, 4000)';

const mayFail = (step: string) => `${step} 2>/dev/null`;

const inBackground = (step: string) => `(${step} >/dev/null 2>&1 &)`;

const withPublicAddresses = `sudo -n env "PATH=$PATH" unshare --net sh -c ${quote(
  [
    "ip link set lo up",
    "ip link add outside type dummy",
    "ip addr add 8.8.4.4/24 dev outside",
    "ip addr add 8.8.4.5/24 dev outside",
    "ip addr add 2606:4700::1/64 dev outside nodad",
    "ip link set outside up",
    "ip route add default dev outside",
    inBackground('"$1" -e "$2"'),
    "shift 2",
    'exec "$@"',
  ].join(" && ")
)} sh ${quote(process.execPath)} ${quote(ownWebServer)}`;

const runtimes = [
  { name: "Node.js", runtime: process.execPath },
  { name: "Bun", runtime: "bun" },
];

describe.skipIf(!isLinux)("a host process of bubblewrapSandbox()", () => {
  describe.each(runtimes)("in $name", ({ runtime }) => {
    it("relays a command to its proxy, exits on its own with a watcher stopped, and leaves no record and no proxy folder", async () => {
      const upstream = await startUpstream("127.0.0.1", "from the host");

      const allowed = plainHttpUrl(`127.0.0.1:${upstream.port}`);
      const refused = plainHttpUrl("refused.example");

      try {
        await expect(
          inHost({
            command: `curl -s ${allowed}; curl -s -o /dev/null -w ' %{http_code}' ${refused}`,
            options: { network: { allow: ["127.0.0.1"] } },
            runtime,
          })
        ).resolves.toStrictEqual(answer("from the host 403"));
      } finally {
        await upstream.close();
      }
    });

    it("refuses every port on the public addresses of its own computer with allow all", async () => {
      const urls = [...ownUrls, plainHttpUrl("8.8.4.4:81")];

      await expect(
        inHost({
          as: withPublicAddresses,
          command: `curl -g -s ${urls.join(" ")}`,
          options: { network: { allow: "all" } },
          runtime,
        })
      ).resolves.toStrictEqual(
        answer(
          [
            "Blocked by the sandbox network policy: 8.8.4.4 is an address of this computer\n",
            "Blocked by the sandbox network policy: 8.8.4.5 is an address of this computer\n",
            "Blocked by the sandbox network policy: 2606:4700::1 is an address of this computer\n",
            "Blocked by the sandbox network policy: 8.8.4.4 is an address of this computer\n",
          ].join("")
        )
      );
    });

    it("reaches the public addresses of its own computer that the list names", async () => {
      const allow = ownUrls.map((url) =>
        new URL(url).hostname.replaceAll(/[[\]]/gu, "")
      );

      await expect(
        inHost({
          as: withPublicAddresses,
          command: `curl -g -s --retry 3 --retry-all-errors ${ownUrls.join(" ")}`,
          options: { network: { allow } },
          runtime,
        })
      ).resolves.toStrictEqual(answer("reachedreachedreached"));
    });

    it("connects to a foreign public address", async () => {
      await expect(
        inHost({
          as: withPublicAddresses,
          command: `curl -s -m 1 ${plainHttpUrl("1.1.1.1:8080")} || echo "curl $?"`,
          options: { network: { allow: "all" } },
          runtime,
        })
      ).resolves.toStrictEqual(answer("curl 28\n"));
    });

    it("starts with a proxy socket as long as Linux allows, and refuses create() when the path is one byte longer", async () => {
      const longest = await inHost({
        command: "echo ran",
        stateIn: withSocketPathOf(107),
        runtime,
      });

      const tooLong = await inHost({
        command: "echo ran",
        stateIn: withSocketPathOf(108),
        runtime,
      });

      expect(longest).toStrictEqual(answer("ran\n"));

      expect(tooLong.stateLeft).toBe("");

      expect(tooLong.output).toMatch(
        /cannot listen on "\/var\/tmp\/[^"]+\/socket": the path has 108 bytes, and Linux allows 107 for a unix socket\. Set XDG_STATE_HOME to a shorter path/u
      );
    });

    it("keeps the file that the user puts in place of a placeholder while a command runs", async () => {
      const dir = await visibleFolder();

      const run = inHost({
        command: "touch started; while [ ! -e go ]; do sleep 0.02; done",
        options: { dir, filesystem: { denyWrite: [".envrc"] } },
        runtime,
      });

      await expect
        .poll(async () => await exists(`${dir}/started`), { timeout: 4000 })
        .toBe(true);

      await sh(
        'cd "$1" && [ -d .envrc ] && rm -r .envrc && echo mine > .envrc; touch go',
        [dir]
      );

      await expect(run).resolves.toStrictEqual(answer(""));

      await expect(sh('cat "$1/.envrc"', [dir])).resolves.toBe("mine\n");
    });
  });

  it("leaves the folders of dir as they were when processes of Node.js and Bun run commands in it at the same time", async () => {
    const dir = await visibleFolder();

    await sh('mkdir "$1/empty"', [dir]);

    const ran = await Promise.all(
      [...runtimes, ...runtimes].map(
        async ({ runtime }) =>
          await inHost({
            command: "ls -d .vscode empty",
            options: {
              dir,
              filesystem: { denyWrite: [".vscode/settings.json", "empty"] },
            },
            runtime,
          })
      )
    );

    expect(ran).toStrictEqual(ran.map(() => answer(".vscode\nempty\n")));

    await expect(sh('cd "$1" && find .', [dir])).resolves.toBe(".\n./empty\n");
  });

  it.each([
    { name: "a slash at its end", spell: (folder: string) => `${folder}/` },
    {
      name: "two slashes inside",
      spell: (folder: string) => `/tmp/${folder.slice("/tmp".length)}`,
    },
    { name: "two slashes in front", spell: (folder: string) => `/${folder}` },
  ])(
    "runs the programs of a folder below /tmp that PATH spells with $name",
    async ({ spell }) => {
      const folder = await untilTestEnds(
        FileSystem.FileSystem.pipe(
          Effect.flatMap((fs) =>
            fs.makeTempDirectoryScoped({ directory: "/tmp" })
          )
        )
      );

      await sh(
        `cd "$1" && printf '#!/bin/sh\necho found\n' > tool && chmod +x tool`,
        [folder]
      );

      await expect(
        inHost({
          as: `env PATH=${spell(folder)}:"$PATH"`,
          command: "tool",
        })
      ).resolves.toStrictEqual(answer("found\n"));
    }
  );

  it.each([
    {
      command: `${mayFail("cat private/bin/key")}; cat bin/tool.txt`,
      name: "hides a denied folder that holds a folder of PATH",
      path: ["private/bin", "bin"],
      stdout: "tool\n",
    },
    {
      command: "cat current/bin/tool.txt; cat current/note",
      name: "shows a link and a folder below that link",
      path: ["current", "current/bin"],
      stdout: "tool\nnote\n",
    },
    {
      command: "cat release/current/note",
      name: "shows a folder and a link in that folder",
      path: ["release", "release/current"],
      stdout: "note\n",
    },
    {
      command: `${mayFail("cat app/lib/secret")}; cat bin/tool.txt`,
      name: "shows no other folder for an entry that leaves a link with two dots",
      path: ["app/current/../lib", "bin"],
      stdout: "tool\n",
    },
  ])(
    "$name, when PATH names it below /tmp",
    async ({ command, path, stdout }) => {
      const folder = await untilTestEnds(
        FileSystem.FileSystem.pipe(
          Effect.flatMap((fs) =>
            fs.makeTempDirectoryScoped({ directory: "/tmp" })
          )
        )
      );

      await sh(
        'cd "$1"; mkdir -p private/bin bin app/lib release/v1/bin; echo KEY > private/bin/key; echo tool | tee bin/tool.txt > release/v1/bin/tool.txt; echo note > release/v1/note; echo SECRET > app/lib/secret; ln -s release/v1 current; ln -s v1 release/current; ln -s ../release/v1 app/current',
        [folder]
      );

      const entries = path.map((name) => `${folder}/${name}`);

      await expect(
        inHost({
          as: `env PATH=${entries.join(":")}:"$PATH"`,
          command: `cd ${folder}; ${command}`,
          options: {
            secrets: { deny: { files: [`${folder}/private`] } },
          },
        })
      ).resolves.toStrictEqual(answer(stdout));
    }
  );

  it("shows nothing of /tmp for a folder of PATH in dir that is a link to it, as a command can make one", async () => {
    const dir = await visibleFolder();

    const folder = await untilTestEnds(
      FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) =>
          fs.makeTempDirectoryScoped({ directory: "/tmp" })
        )
      )
    );

    await sh('echo SECRET > "$1/key"; ln -s "$1" "$2/bin"', [folder, dir]);

    await expect(
      inHost({
        as: `env PATH=${dir}/bin:"$PATH"`,
        command: [mayFail(`cat bin/key ${folder}/key`), "echo ran"].join("; "),
        options: { dir },
      })
    ).resolves.toStrictEqual(answer("ran\n"));
  });

  it("shows a command of a program in /tmp nothing of /tmp but that program", async () => {
    const program = `/tmp/app-${uuidV4Unsafe()}`;

    await sh('cp "$1" "$2"', [process.execPath, program]);

    try {
      await expect(
        inHost({
          command: `ls -d /tmp/* | grep -vx "$(dirname "$HOME")"`,
          runtime: program,
        })
      ).resolves.toStrictEqual(answer(`${program}\n`));
    } finally {
      await sh('rm "$1"', [program]);
    }
  });

  it("refuses create() without a word about namespaces when the relay does not start", async () => {
    const folder = await visibleFolder();

    await sh('cp "$2" "$1/runtime"', [folder, process.execPath]);

    const { output, stateLeft } = await inHost({
      command: ":",
      options: { secrets: { deny: { files: [folder] } } },
      runtime: `${folder}/runtime`,
    });

    expect(output).toMatch(
      /^\{"message":".*the relay to the proxy did not start.*","reason":"failed-test-command"\}$/u
    );

    expect(stateLeft).toBe("");
  });

  it("hides a denied file from a command of root", async () => {
    const root = await visibleFolder();

    await sh(
      'cd "$1"; echo KEY > key; mkdir dir; sudo -n chown 0 key dir; chmod 777 "$1"',
      [root]
    );

    const { output } = await inHost({
      as: "sudo -n",
      command: [
        `id -u; cat ${root}/key; echo evil > ${root}/key; umount ${root}/key`,
        mayFail(`cat ${root}/key`),
        ":",
      ].join("; "),
      options: {
        dir: `${root}/dir`,
        secrets: { deny: { files: [`${root}/key`] } },
      },
    });

    expect(output).toContain(String.raw`"stdout":"0\n"`);
  });

  it.each(
    ["700", "711", "750", "755"].flatMap((mode) => [
      { mode, as: "sudo -n", name: "root", owner: "", whose: "a user" },
      { mode, as: "", name: "a user", owner: "sudo -n", whose: "root" },
    ])
  )(
    "runs a command that cannot connect to the socket, when the host runs as $name and the socket lies in a folder of $whose with mode $mode",
    async ({ as, mode, owner }) => {
      const root = await visibleFolder();

      const socket = `${root}/folder/socket`;

      await sh(
        `cd "$1"; chmod 755 .; ${owner} mkdir folder; ${owner} chmod ${mode} folder`,
        [root]
      );

      const answers = await listenOn([socket], { as: owner });

      const { output } = await inHost({
        as,
        command: `${connectTo([socket])} | grep host; echo ran`,
      });

      await expect(answers()).resolves.toBe("host");

      expect(output).toContain(String.raw`"stdout":"ran\n"`);
    }
  );

  it("hides a socket from a command of root that an ACL entry lets root use, in a folder of a user with mode 700", async () => {
    const root = await visibleFolder();

    const socket = `${root}/folder/socket`;

    await sh('cd "$1"; chmod 755 .; mkdir -m 700 folder', [root]);

    const answers = await listenOn([socket]);

    await sh(
      'chmod 700 "$1/folder/socket" && setfacl -m u:root:rwx "$1/folder" "$1/folder/socket"',
      [root]
    );

    const { output } = await inHost({
      as: "sudo -n",
      command: `${connectTo([socket])} | grep host; echo ran`,
    });

    await expect(answers()).resolves.toBe("host");

    expect(output).toContain(String.raw`"stdout":"ran\n"`);
  });

  it("runs a command of root with a runtime in the home folder of a user who has a socket in a closed folder there", async () => {
    const home = await visibleFolder();

    const socket = `${home}/.ssh/agent`;

    await sh(
      'cd "$1" && mkdir .nvm .ssh && cp "$2" .nvm/node && chmod 711 . && chmod 700 .ssh',
      [home, process.execPath]
    );

    const answers = await listenOn([socket]);

    const { output } = await inHost({
      as: "sudo -n",
      command: "echo ran",
      runtime: `${home}/.nvm/node`,
    });

    await expect(answers()).resolves.toBe("host");

    expect(output).toContain(String.raw`"stdout":"ran\n"`);
  });

  it.each([
    { mode: "777", name: "in a closed folder there", socket: "closed/socket" },
    { mode: "755", name: "that only its owner may use", socket: "socket" },
  ])(
    "runs a program of PATH in a folder that the user may not list, when somebody else has a socket $name",
    async ({ mode, socket }) => {
      const folder = await visibleFolder();

      await sh(
        `cd "$1" && printf '#!/bin/sh\necho found\n' > tool && chmod +x tool && mkdir -m 700 closed && sudo -n chown 0:0 closed . && sudo -n chmod 711 .`,
        [folder]
      );

      const answers = await listenOn([`${folder}/${socket}`], {
        as: "sudo -n",
      });

      await sh(`sudo -n chmod ${mode} "$1"`, [`${folder}/${socket}`]);

      await expect(
        inHost({ as: `env PATH=${folder}:"$PATH"`, command: "tool" })
      ).resolves.toStrictEqual(answer("found\n"));

      await expect(answers()).resolves.toBe("host");
    }
  );

  it.each([
    { name: "dir", options: (folder: string) => ({ dir: folder }) },
    {
      name: "a filesystem.allowWrite entry",
      options: (folder: string) => ({ filesystem: { allowWrite: [folder] } }),
    },
  ])(
    "refuses create() and names the socket, when somebody else has one in $name that the user may not list",
    async ({ options }) => {
      const folder = await visibleFolder();

      await sh('sudo -n chown 0:0 "$1" && sudo -n chmod 733 "$1"', [folder]);

      const answers = await listenOn([`${folder}/socket`], { as: "sudo -n" });

      const create = bubblewrapSandbox(options(folder)).create({});

      await expect(create).rejects.toThrow(`${folder}/socket`);

      await expect(answers()).resolves.toBe("host");
    }
  );

  it("hides only the socket in a dir that the user owns and may not list", async () => {
    const dir = await visibleFolder();

    const socket = `${dir}/socket`;

    await sh('echo kept > "$1/file"; chmod 333 "$1"', [dir]);

    const answers = await listenOn([socket]);

    const box = await sandboxOf({ dir });

    const { stdout } = await box.process.exec(
      `${connectTo([socket])} | grep host; cat file`
    );

    await expect(answers()).resolves.toBe("host");

    expect(stdout).toBe("kept\n");
  });

  it("connects to no socket of a host program, whatever its name holds, nor to one in a closed folder that the command opens", async () => {
    const dir = await visibleFolder();

    const row = "row\n0000000000000000: 00000002 00000000 00010000 0001 01 1 ";

    const sockets = [
      "two  spaces/s",
      " first",
      "last ",
      "tab\t",
      "line\nbreak",
      "end of line\n",
      `${row}/s`,
      "closed/s",
    ].map((name) => `${dir}/${name}`);

    await sh('cd "$1"; mkdir "two  spaces" "$2" closed', [dir, row]);

    const answers = await listenOn(sockets.map(quote));

    await sh('chmod 000 "$1/closed"', [dir]);

    const box = await sandboxOf({ dir });

    const { stdout } = await box.process.exec(
      `chmod 700 closed; ${connectTo(sockets.map(quote))} | grep host; echo done`
    );

    await expect(answers()).resolves.toBe("host".repeat(sockets.length));

    expect(stdout).toBe("done\n");
  });

  it("refuses create() with the text of bwrap when the host lets nobody make a namespace, and leaves no folder", async () => {
    const baseDir = await visibleFolder();

    await sh('chmod 777 "$1"', [baseDir]);

    const { output, stateLeft } = await inHost({
      as: withoutNamespaces,
      command: ":",
      options: { baseDir },
    });

    expect(output).toMatch(
      /^\{"message":".*bubblewrap said: bwrap: .+","reason":"blocked-user-namespaces"\}$/u
    );

    expect(stateLeft).toBe("");

    await expect(sh('ls "$1"', [baseDir])).resolves.toBe("");
  });

  it("ends every process of a command when the host gets SIGKILL, and then leaves the placeholder behind", async () => {
    const dir = await visibleFolder();

    const marker = `beat-${uuidV4Unsafe()}`;

    const run = inHost({
      as: `sh -c 'echo $$ > ${quote(dir).replaceAll("'", "")}/pid; exec "$@"' sh`,
      command: `(setsid sh -c 'while :; do echo ${marker} >> beats; sleep 0.02; done' &) ; sleep 60`,
      options: { dir, filesystem: { denyWrite: [".envrc"] } },
    });

    await expect
      .poll(async () => await exists(`${dir}/beats`), { timeout: 4000 })
      .toBe(true);

    await sh('kill -9 "$(cat "$1/pid")"', [dir]);

    await run;

    await expect
      .poll(async () => await sh(`pgrep -fc "[b]${marker.slice(1)}"`), {
        timeout: 2000,
      })
      .toBe("0\n");

    await expect(exists(`${dir}/.envrc`)).resolves.toBeTruthy();
  });
});
