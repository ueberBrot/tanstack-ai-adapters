import { describe, expect, it } from "@effect/vitest";

import { quote } from "../native.test-utils.ts";
import { isLinux } from "../platform.test-utils.ts";
import { plainHttpUrl, startUpstream } from "../sandbox.test-utils.ts";
import { sh, visibleFolder } from "./linux.test-utils.ts";

const fixture = new URL("../fixtures/bubblewrapHost.ts", import.meta.url)
  .pathname;

interface HostCase {
  readonly as?: string;
  readonly command: string;
  readonly options?: object;
  readonly runtime?: string;
}

const inHost = async ({
  as = "",
  command,
  options = {},
  runtime = process.execPath,
}: HostCase) => {
  const state = await visibleFolder();

  await sh('chmod 777 "$1"', [state]);

  const output = await sh(
    `${as} env XDG_STATE_HOME="$1" HOST_OPTIONS="$2" HOST_COMMAND="$3" "$4" "$5"`,
    [state, JSON.stringify(options), command, runtime, fixture]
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

const withoutNamespaces =
  "sudo -n unshare --user --map-root-user sh -c 'echo 0 > /proc/sys/user/max_user_namespaces && exec \"$@\"' sh";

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

    const marker = `beat-${crypto.randomUUID()}`;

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
