import { describe, expect, it } from "@effect/vitest";
import { uuidV4Unsafe } from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { quote } from "../native.test-utils.ts";
import { isLinux } from "../platform.test-utils.ts";
import {
  fileOf,
  plainHttpUrl,
  startUpstream,
  untilTestEnds,
} from "../sandbox.test-utils.ts";
import { sh, visibleFolder } from "./linux.test-utils.ts";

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

const ownUrls = ["8.8.4.4:8080", "[2606:4700::1]:8080"].map((authority) =>
  plainHttpUrl(authority)
);

const ownWebServer =
  'require("node:http").createServer((_, answer) => answer.end("reached")).listen(8080); setTimeout(process.exit, 4000)';

const withPublicAddresses = `sudo -n env "PATH=$PATH" unshare --net sh -c ${quote(
  [
    "ip link set lo up",
    "ip addr add 8.8.4.4/32 dev lo",
    "ip addr add 2606:4700::1/128 dev lo",
    "ip link add outside type dummy",
    "ip link set outside up",
    "ip route add default dev outside",
    "echo 1 > /proc/sys/net/ipv4/ip_nonlocal_bind",
    '("$1" -e "$2" >/dev/null 2>&1 &)',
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
      ).resolves.toStrictEqual(answer("reachedreached"));
    });

    it("connects to a foreign public address, also where Linux lets a program listen on any address", async () => {
      await expect(
        inHost({
          as: withPublicAddresses,
          command: `curl -s -m 1 ${plainHttpUrl("1.1.1.1:8080")} || echo "curl $?"`,
          options: { network: { allow: "all" } },
          runtime,
        })
      ).resolves.toStrictEqual(answer("curl 28\n"));
    });

    it("says that it cannot connect to an address without a route", async () => {
      const { output } = await inHost({
        as: withPublicAddresses,
        command: `curl -g -s ${plainHttpUrl("[2606:4700::2]:8080")}`,
        options: { network: { allow: "all" } },
        runtime,
      });

      expect(output).toContain("Cannot connect to [2606:4700::2]:8080");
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
      command: "cat private/bin/key 2>/dev/null; cat bin/tool.txt",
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
      command: "cat app/lib/secret 2>/dev/null; cat bin/tool.txt",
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
      command: `id -u; cat ${root}/key; echo evil > ${root}/key; umount ${root}/key; cat ${root}/key 2>/dev/null; :`,
      options: {
        dir: `${root}/dir`,
        secrets: { deny: { files: [`${root}/key`] } },
      },
    });

    expect(output).toContain(String.raw`"stdout":"0\n"`);
  });

  it.each([
    {
      as: "sudo -n",
      name: "root, and the socket lies in a user's folder",
      socket: "",
    },
    {
      as: "",
      name: "a user, and the socket lies in root's folder",
      socket: "sudo -n",
    },
  ])(
    "runs commands when the host runs as $name that nobody else enters",
    async ({ as, socket }) => {
      const root = await visibleFolder();

      await sh(
        `cd "$1"; chmod 755 .; mkdir -m 700 closed; [ -z "${socket}" ] || ${socket} chown 0 closed; (${socket} setsid perl -MIO::Socket::UNIX -e 'my $server = IO::Socket::UNIX->new(Local => "$ARGV[0]/closed/socket", Listen => 1); open my $ready, ">", "$ARGV[0]/closed/ready"; alarm 4; $server->accept' "$1" >/dev/null 2>&1 &); while ! sudo -n test -e closed/ready; do sleep 0.02; done`,
        [root]
      );

      const { output } = await inHost({
        as,
        command: `echo ran; cat ${root}/closed/ready`,
      });

      expect(output).toContain(String.raw`"stdout":"ran\n"`);

      await sh('sudo -n rm -rf "$1/closed"', [root]);
    }
  );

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
