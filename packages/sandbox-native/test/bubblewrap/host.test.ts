import { describe, expect, it } from "@effect/vitest";
import { uuidV4Unsafe } from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { identity } from "effect/Function";

import { bubblewrapSandbox } from "../../src/Bubblewrap.ts";
import { quote } from "../native.test-utils.ts";
import { isLinux } from "../platform.test-utils.ts";
import {
  destroyWhenScopeCloses,
  eventually,
  fileOf,
  plainHttpUrl,
  startUpstream,
  withHostFileSystem,
} from "../sandbox.test-utils.ts";
import { mayFail } from "../shell.test-utils.ts";
import {
  connectTo,
  listenOn,
  providerIn,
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

const inHost = Effect.fnUntraced(function* inHost({
  as = "",
  command,
  options = {},
  runtime = process.execPath,
  stateIn = (folder) => folder,
}: HostCase) {
  const state = yield* visibleFolder;

  const host = yield* fixture;

  yield* sh('chmod 777 "$1"', [state]);

  const output = yield* sh(
    `${as} env XDG_STATE_HOME="$1" HOST_OPTIONS="$2" HOST_COMMAND="$3" "$4" "$5"`,
    [stateIn(state), JSON.stringify(options), command, runtime, host]
  );

  return {
    output: output.trim(),
    stateLeft: yield* sh(
      'sudo -n chown -R "$(id -u)" "$1"; cd "$1" && find . -type f -o -type s -o -name "proxy-*"',
      [state]
    ),
  };
});

const answer = (stdout: string) => ({
  output: JSON.stringify({ exitCode: 0, stderr: "", stdout }),
  stateLeft: "",
});

const exists = Effect.fnUntraced(function* exists(path: string) {
  return (yield* sh('[ -e "$1" ] && echo yes', [path])) === "yes\n";
});

const folderInTmp = withHostFileSystem(
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) => fs.makeTempDirectoryScoped({ directory: "/tmp" }))
  )
);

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
    it.live(
      "relays a command to its proxy, exits on its own with a watcher stopped, and leaves no record and no folder of its proxy and its published ports",
      Effect.fnUntraced(function* relaysACommandTo() {
        const upstream = yield* startUpstream("127.0.0.1", "from the host");

        const allowed = plainHttpUrl(`127.0.0.1:${upstream.port}`);
        const refused = plainHttpUrl("refused.example");

        expect(
          yield* inHost({
            command: `curl -s ${allowed}; curl -s -o /dev/null -w ' %{http_code}' ${refused}`,
            options: {
              network: { allow: ["127.0.0.1"] },
              publishPorts: [3000],
            },
            runtime,
          })
        ).toStrictEqual(answer("from the host 403"));
      })
    );

    it.live(
      "refuses every port on the public addresses of its own computer with allow all, and connects to a foreign one",
      Effect.fnUntraced(function* refusesEveryPortOn() {
        const urls = [...ownUrls, plainHttpUrl("8.8.4.4:81")];

        expect(
          yield* inHost({
            as: withPublicAddresses,
            command: `curl -g -s ${urls.join(" ")}; curl -s -m 1 ${plainHttpUrl("1.1.1.1:8080")} || echo "curl $?"`,
            options: { network: { allow: "all" } },
            runtime,
          })
        ).toStrictEqual(
          answer(
            [
              "Blocked by the sandbox network policy: 8.8.4.4 is an address of this computer\n",
              "Blocked by the sandbox network policy: 8.8.4.5 is an address of this computer\n",
              "Blocked by the sandbox network policy: 2606:4700::1 is an address of this computer\n",
              "Blocked by the sandbox network policy: 8.8.4.4 is an address of this computer\n",
              "curl 28\n",
            ].join("")
          )
        );
      })
    );

    it.live(
      "reaches the public addresses of its own computer that the list names",
      Effect.fnUntraced(function* reachesThePublicAddresses() {
        const allow = ownUrls.map((url) =>
          new URL(url).hostname.replaceAll(/[[\]]/gu, "")
        );

        expect(
          yield* inHost({
            as: withPublicAddresses,
            command: `curl -g -s --retry 3 --retry-all-errors ${ownUrls.join(" ")}`,
            options: { network: { allow } },
            runtime,
          })
        ).toStrictEqual(answer("reachedreachedreached"));
      })
    );

    it.live(
      "starts with a proxy socket as long as Linux allows, and refuses create() when the path is one byte longer",
      Effect.fnUntraced(function* startsWithAProxy() {
        const longest = yield* inHost({
          command: "echo ran",
          stateIn: withSocketPathOf(107),
          runtime,
        });

        const tooLong = yield* inHost({
          command: "echo ran",
          stateIn: withSocketPathOf(108),
          runtime,
        });

        expect(longest).toStrictEqual(answer("ran\n"));

        expect(tooLong.stateLeft).toBe("");

        expect(tooLong.output).toMatch(
          /cannot listen on "\/var\/tmp\/[^"]+\/socket": the path has 108 bytes, and Linux allows 107 for a unix socket\. Set XDG_STATE_HOME to a shorter path/u
        );
      })
    );

    it.live(
      "keeps the file that the user puts in place of a placeholder while a command runs",
      Effect.fnUntraced(function* keepsTheFileThat() {
        const dir = yield* visibleFolder;

        const run = yield* Effect.forkChild(
          inHost({
            command: "touch started; while [ ! -e go ]; do sleep 0.02; done",
            options: { dir, filesystem: { denyWrite: [".envrc"] } },
            runtime,
          })
        );

        expect(
          yield* eventually(exists(`${dir}/started`), identity, "4 seconds")
        ).toBeTruthy();

        yield* sh(
          'cd "$1" && [ -d .envrc ] && rm -r .envrc && echo mine > .envrc; touch go',
          [dir]
        );

        expect(yield* Fiber.join(run)).toStrictEqual(answer(""));

        expect(yield* sh('cat "$1/.envrc"', [dir])).toBe("mine\n");
      })
    );
  });

  it.live(
    "leaves the folders of dir as they were when processes of Node.js and Bun run commands in it at the same time",
    Effect.fnUntraced(function* leavesTheFoldersOf() {
      const dir = yield* visibleFolder;

      yield* sh('mkdir "$1/empty"', [dir]);

      const ran = yield* Effect.forEach(
        [...runtimes, ...runtimes],
        ({ runtime }) =>
          Effect.gen(function* each() {
            return yield* inHost({
              command: "ls -d .vscode empty",
              options: {
                dir,
                filesystem: { denyWrite: [".vscode/settings.json", "empty"] },
              },
              runtime,
            });
          }),
        { concurrency: "unbounded" }
      );

      expect(ran).toStrictEqual(ran.map(() => answer(".vscode\nempty\n")));

      expect(yield* sh('cd "$1" && find .', [dir])).toBe(".\n./empty\n");
    })
  );

  it.live(
    "runs the programs of folders below /tmp that PATH spells with a slash at its end, two slashes inside and two slashes in front",
    Effect.fnUntraced(function* runsTheProgramsOf() {
      const folder = yield* folderInTmp;

      yield* sh(
        `cd "$1"; for name in end inside front; do mkdir $name; printf '#!/bin/sh\necho %s\n' $name > $name/in-$name; chmod +x $name/in-$name; done`,
        [folder]
      );

      const entries = [
        `${folder}/end/`,
        `/tmp/${folder.slice("/tmp".length)}/inside`,
        `/${folder}/front`,
      ];

      expect(
        yield* inHost({
          as: `env PATH=${entries.join(":")}:"$PATH"`,
          command: "in-end; in-inside; in-front",
        })
      ).toStrictEqual(answer("end\ninside\nfront\n"));
    })
  );

  it.live(
    "runs a program of a folder of PATH that lies in another sandbox",
    Effect.fnUntraced(function* runsProgramInSandbox() {
      const world = yield* visibleFolder;

      const { fs, id } = yield* destroyWhenScopeCloses(
        async () =>
          await providerIn(world, { baseDir: `${world}/boxes` }).create({})
      );

      yield* Effect.promise(async () => {
        await fs.write("bin/tool", "#!/bin/sh\necho tool\n");
      });

      const bin = `${id}/workspace/bin`;

      yield* sh('chmod +x "$1/tool"', [bin]);

      expect(
        yield* inHost({
          as: `env PATH=${bin}:"$PATH"`,
          command: "tool",
          stateIn: () => world,
        })
      ).toStrictEqual(answer("tool\n"));
    })
  );

  it.live.each([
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
    Effect.fnUntraced(function* whenPathNamesIt({ command, path, stdout }) {
      const folder = yield* folderInTmp;

      yield* sh(
        'cd "$1"; mkdir -p private/bin bin app/lib release/v1/bin; echo KEY > private/bin/key; echo tool | tee bin/tool.txt > release/v1/bin/tool.txt; echo note > release/v1/note; echo SECRET > app/lib/secret; ln -s release/v1 current; ln -s v1 release/current; ln -s ../release/v1 app/current',
        [folder]
      );

      const entries = path.map((name) => `${folder}/${name}`);

      expect(
        yield* inHost({
          as: `env PATH=${entries.join(":")}:"$PATH"`,
          command: `cd ${folder}; ${command}`,
          options: {
            secrets: { deny: { files: [`${folder}/private`] } },
          },
        })
      ).toStrictEqual(answer(stdout));
    })
  );

  it.live(
    "shows nothing of /tmp for a folder of PATH in dir that is a link to it, as a command can make one",
    Effect.fnUntraced(function* showsNothingOfTmp() {
      const dir = yield* visibleFolder;

      const folder = yield* folderInTmp;

      yield* sh('echo SECRET > "$1/key"; ln -s "$1" "$2/bin"', [folder, dir]);

      expect(
        yield* inHost({
          as: `env PATH=${dir}/bin:"$PATH"`,
          command: [mayFail(`cat bin/key ${folder}/key`), "echo ran"].join(
            "; "
          ),
          options: { dir },
        })
      ).toStrictEqual(answer("ran\n"));
    })
  );

  it.live(
    "shows a command of a program in /tmp nothing of /tmp but that program",
    Effect.fnUntraced(function* showsACommandOf() {
      const program = `/tmp/app-${uuidV4Unsafe()}`;

      yield* sh('cp "$1" "$2"', [process.execPath, program]);

      yield* Effect.addFinalizer(() =>
        sh('rm "$1"', [program]).pipe(Effect.orDie)
      );

      expect(
        yield* inHost({
          command: `ls -d /tmp/* | grep -vx "$(dirname "$HOME")"`,
          runtime: program,
        })
      ).toStrictEqual(answer(`${program}\n`));
    })
  );

  it.live(
    "refuses create() without a word about namespaces when the relay does not start",
    Effect.fnUntraced(function* refusesCreateWithoutA() {
      const folder = yield* visibleFolder;

      yield* sh('cp "$2" "$1/runtime"', [folder, process.execPath]);

      const { output, stateLeft } = yield* inHost({
        command: ":",
        options: { secrets: { deny: { files: [folder] } } },
        runtime: `${folder}/runtime`,
      });

      expect(output).toMatch(
        /^\{"message":".*the relay to the proxy did not start.*","reason":"failed-test-command"\}$/u
      );

      expect(stateLeft).toBe("");
    })
  );

  it.live(
    "hides a denied file from a command of root",
    Effect.fnUntraced(function* hidesADeniedFile() {
      const root = yield* visibleFolder;

      yield* sh(
        'cd "$1"; echo KEY > key; mkdir dir; sudo -n chown 0 key dir; chmod 777 "$1"',
        [root]
      );

      const { output } = yield* inHost({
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
    })
  );

  it.live.each([
    { as: "sudo -n", name: "root", owner: "", whose: "a user" },
    { as: "", name: "a user", owner: "sudo -n", whose: "root" },
  ])(
    "runs a command that cannot connect to the sockets, when the host runs as $name and the sockets lie in folders of $whose with the modes 700, 711, 750 and 755",
    Effect.fnUntraced(function* runsACommandThat({ as, owner }) {
      const root = yield* visibleFolder;

      const modes = ["700", "711", "750", "755"];

      const sockets = modes.map((mode) => `${root}/${mode}/socket`);

      yield* sh(
        `cd "$1"; chmod 755 .; for mode in ${modes.join(" ")}; do ${owner} mkdir $mode; ${owner} chmod $mode $mode; done`,
        [root]
      );

      const answers = yield* listenOn(sockets, { as: owner });

      const { output } = yield* inHost({
        as,
        command: `${connectTo(sockets)} | grep host; echo ran`,
      });

      expect(yield* answers).toBe("host".repeat(modes.length));

      expect(output).toContain(String.raw`"stdout":"ran\n"`);
    })
  );

  it.live(
    "hides a socket from a command of root that an ACL entry lets root use, in a folder of a user with mode 700",
    Effect.fnUntraced(function* hidesASocketFrom() {
      const root = yield* visibleFolder;

      const socket = `${root}/folder/socket`;

      yield* sh('cd "$1"; chmod 755 .; mkdir -m 700 folder', [root]);

      const answers = yield* listenOn([socket]);

      yield* sh(
        'chmod 700 "$1/folder/socket" && setfacl -m u:root:rwx "$1/folder" "$1/folder/socket"',
        [root]
      );

      const { output } = yield* inHost({
        as: "sudo -n",
        command: `${connectTo([socket])} | grep host; echo ran`,
      });

      expect(yield* answers).toBe("host");

      expect(output).toContain(String.raw`"stdout":"ran\n"`);
    })
  );

  it.live(
    "runs a command of root with a runtime in the home folder of a user who has a socket in a closed folder there",
    Effect.fnUntraced(function* runsACommandOf() {
      const home = yield* visibleFolder;

      const socket = `${home}/.ssh/agent`;

      yield* sh(
        'cd "$1" && mkdir .nvm .ssh && cp "$2" .nvm/node && chmod 711 . && chmod 700 .ssh',
        [home, process.execPath]
      );

      const answers = yield* listenOn([socket]);

      const { output } = yield* inHost({
        as: "sudo -n",
        command: "echo ran",
        runtime: `${home}/.nvm/node`,
      });

      expect(yield* answers).toBe("host");

      expect(output).toContain(String.raw`"stdout":"ran\n"`);
    })
  );

  it.live.each([
    { mode: "777", name: "in a closed folder there", socket: "closed/socket" },
    { mode: "755", name: "that only its owner may use", socket: "socket" },
  ])(
    "runs a program of PATH in a folder that the user may not list, when somebody else has a socket $name",
    Effect.fnUntraced(function* runsAProgramOf({ mode, socket }) {
      const folder = yield* visibleFolder;

      yield* sh(
        `cd "$1" && printf '#!/bin/sh\necho found\n' > tool && chmod +x tool && mkdir -m 700 closed && sudo -n chown 0:0 closed . && sudo -n chmod 711 .`,
        [folder]
      );

      const answers = yield* listenOn([`${folder}/${socket}`], {
        as: "sudo -n",
      });

      yield* sh(`sudo -n chmod ${mode} "$1"`, [`${folder}/${socket}`]);

      expect(
        yield* inHost({ as: `env PATH=${folder}:"$PATH"`, command: "tool" })
      ).toStrictEqual(answer("found\n"));

      expect(yield* answers).toBe("host");
    })
  );

  it.live.each([
    { name: "dir", options: (folder: string) => ({ dir: folder }) },
    {
      name: "a filesystem.allowWrite entry",
      options: (folder: string) => ({ filesystem: { allowWrite: [folder] } }),
    },
  ])(
    "refuses create() and names the socket, when somebody else has one in $name that the user may not list",
    Effect.fnUntraced(function* refusesCreateAndNames({ options }) {
      const folder = yield* visibleFolder;

      yield* sh('sudo -n chown 0:0 "$1" && sudo -n chmod 733 "$1"', [folder]);

      const answers = yield* listenOn([`${folder}/socket`], { as: "sudo -n" });

      const create = bubblewrapSandbox(options(folder)).create({});

      yield* Effect.promise(async () => {
        await expect(create).rejects.toThrow(`${folder}/socket`);
      });

      expect(yield* answers).toBe("host");
    })
  );

  it.live(
    "hides only the socket in a dir that the user owns and may not list",
    Effect.fnUntraced(function* hidesOnlyTheSocket() {
      const dir = yield* visibleFolder;

      const socket = `${dir}/socket`;

      yield* sh('echo kept > "$1/file"; chmod 333 "$1"', [dir]);

      const answers = yield* listenOn([socket]);

      const box = yield* sandboxOf({ dir });

      const { stdout } = yield* Effect.promise(
        async () =>
          await box.process.exec(`${connectTo([socket])} | grep host; cat file`)
      );

      expect(yield* answers).toBe("host");

      expect(stdout).toBe("kept\n");
    })
  );

  it.live(
    "connects to no socket of a host program, whatever its name holds, nor to one in a closed folder that the command opens",
    Effect.fnUntraced(function* connectsToNoSocket() {
      const dir = yield* visibleFolder;

      const row =
        "row\n0000000000000000: 00000002 00000000 00010000 0001 01 1 ";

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

      yield* sh('cd "$1"; mkdir "two  spaces" "$2" closed', [dir, row]);

      const answers = yield* listenOn(sockets.map(quote));

      yield* sh('chmod 000 "$1/closed"', [dir]);

      const box = yield* sandboxOf({ dir });

      const { stdout } = yield* Effect.promise(
        async () =>
          await box.process.exec(
            `chmod 700 closed; ${connectTo(sockets.map(quote))} | grep host; echo done`
          )
      );

      expect(yield* answers).toBe("host".repeat(sockets.length));

      expect(stdout).toBe("done\n");
    })
  );

  it.live(
    "removes no file outside dir when a command that started before a socket led the folder of that socket elsewhere",
    Effect.fnUntraced(function* removesNothingOutside() {
      const root = yield* visibleFolder;
      const dir = `${root}/dir`;
      const socket = `${dir}/sockets/app`;

      yield* sh(
        'mkdir -p "$1/dir/sockets" "$1/outside"; : > "$1/outside/app"; chmod 444 "$1/outside/app"',
        [root]
      );

      const box = yield* sandboxOf({ dir });

      const older = yield* Effect.promise(
        async () =>
          await box.process.spawn(
            `echo up; read -r _; mv sockets moved && ln -s ${quote(root)}/outside sockets && : > swapped`
          )
      );

      yield* Effect.promise(
        async () => await older.stdout[Symbol.asyncIterator]().next()
      );

      yield* listenOn([socket]);

      const hiding = yield* Effect.promise(
        async () => await box.process.spawn("echo up; read -r _")
      );

      yield* Effect.promise(
        async () => await hiding.stdout[Symbol.asyncIterator]().next()
      );

      yield* Effect.promise(async () => {
        await older.stdin.write("go\n");
      });

      yield* eventually(exists(`${dir}/swapped`), identity, "4 seconds");

      yield* Effect.promise(async () => {
        await hiding.stdin.write("go\n");

        await hiding.wait();
      });

      expect(yield* sh('ls "$1/outside"', [root])).toBe("app\n");
    })
  );

  it.live(
    "refuses create() with the text of bwrap when the host lets nobody make a namespace, and leaves no folder",
    Effect.fnUntraced(function* refusesCreateWithThe() {
      const baseDir = yield* visibleFolder;

      yield* sh('chmod 777 "$1"', [baseDir]);

      const { output, stateLeft } = yield* inHost({
        as: withoutNamespaces,
        command: ":",
        options: { baseDir },
      });

      expect(output).toMatch(
        /^\{"message":".*bubblewrap said: bwrap: .+","reason":"blocked-user-namespaces"\}$/u
      );

      expect(stateLeft).toBe("");

      expect(yield* sh('ls "$1"', [baseDir])).toBe("");
    })
  );

  it.live(
    "ends every process of a command when the host gets SIGKILL, and then leaves the placeholder behind",
    Effect.fnUntraced(function* endsEveryProcessOf() {
      const dir = yield* visibleFolder;

      const marker = `beat-${uuidV4Unsafe()}`;

      const run = yield* Effect.forkChild(
        inHost({
          as: `sh -c 'echo $$ > ${quote(dir).replaceAll("'", "")}/pid; exec "$@"' sh`,
          command: `(setsid sh -c 'while :; do echo ${marker} >> beats; sleep 0.02; done' &) ; sleep 60`,
          options: { dir, filesystem: { denyWrite: [".envrc"] } },
        })
      );

      expect(
        yield* eventually(exists(`${dir}/beats`), identity, "4 seconds")
      ).toBeTruthy();

      yield* sh('kill -9 "$(cat "$1/pid")"', [dir]);

      yield* Fiber.join(run);

      expect(
        yield* eventually(
          sh(`pgrep -fc "[b]${marker.slice(1)}"`),
          (count) => count === "0\n",
          "2 seconds"
        )
      ).toBe("0\n");

      expect(yield* exists(`${dir}/.envrc`)).toBeTruthy();
    })
  );
});
