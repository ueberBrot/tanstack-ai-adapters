import * as NodeSocket from "@effect/platform-node-shared/NodeSocket";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { watchWorkspace } from "@tanstack/ai-sandbox";
import type { SandboxHandle, SpawnHandle } from "@tanstack/ai-sandbox";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { identity, pipe } from "effect/Function";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Record from "effect/Record";
import * as Stream from "effect/Stream";

import { signalNumbers } from "../../src/platform/exitStatus.ts";
import {
  isLinux,
  isSupported,
  native,
  nativeSandbox,
} from "../platform.test-utils.ts";
import {
  hostPidsOf,
  hostWithCommands,
  isRunning,
  onHost,
} from "../sandbox.test-utils.ts";

const exists = async (path: string) =>
  await onHost(
    Effect.gen(function* existsOnHost() {
      const fs = yield* FileSystem.FileSystem;

      return yield* fs.exists(path);
    })
  );

const exitOnHost = async (script: string, path: string) =>
  await Effect.runPromise(
    ChildProcessSpawner.ChildProcessSpawner.pipe(
      Effect.flatMap((spawner) =>
        spawner.exitCode(
          ChildProcess.make("/bin/sh", ["-c", script, "sh", path])
        )
      ),
      Effect.provide(hostWithCommands)
    )
  );

const output = async (sandbox: SandboxHandle, command: string) => {
  const { stdout } = await sandbox.process.exec(command);

  return stdout;
};

const textUntil = async ({ stdout }: SpawnHandle, end: string) =>
  await Effect.runPromise(
    Stream.fromAsyncIterable(stdout, identity).pipe(
      Stream.scan(
        () => "",
        (text, part) => text + part
      ),
      Stream.takeUntil((text) => text.endsWith(end)),
      Stream.runLast,
      Effect.map(Option.getOrElse(() => ""))
    )
  );

const unset = (name: string) => ["${", name, "-none}"].join("");

const signalsWithCrashReportOnMacos = [
  "ABRT",
  "FPE",
  "ILL",
  "QUIT",
  "SEGV",
  "SYS",
  "TRAP",
];

const endingSignals = [
  "ALRM",
  "BUS",
  "HUP",
  "INT",
  "KILL",
  "PIPE",
  "PROF",
  "TERM",
  "USR1",
  "USR2",
  "VTALRM",
  "XCPU",
  "XFSZ",
  ...(isLinux ? signalsWithCrashReportOnMacos : []),
];

const registry = "registry.npmjs.org";

const reachesRegistry = async () =>
  await onHost(
    NodeSocket.makeNet({
      host: registry,
      openTimeout: "3 seconds",
      port: 443,
    }).pipe(
      Effect.scoped,
      Effect.as(true),
      Effect.orElseSucceed(() => false)
    )
  );

const isOnPathInSandbox = async (tool: string) => {
  const box = await nativeSandbox({
    network: { allow: [registry] },
  }).create({});

  try {
    const found = await box.process.exec(`command -v ${tool}`);

    return found.exitCode === 0;
  } finally {
    await box.destroy();
  }
};

const registryReachable = isSupported && (await reachesRegistry());

const pnpmOnPath = registryReachable && (await isOnPathInSandbox("pnpm"));

const bunOnPath = registryReachable && (await isOnPathInSandbox("bun"));

const probeManifest = JSON.stringify({
  dependencies: { "is-number": "7.0.0" },
  name: "probe",
  version: "1.0.0",
});

const installWith = async (tool: string) => {
  const box = await nativeSandbox({
    network: { allow: [registry] },
  }).create({});

  try {
    const result = await box.process.exec(
      [
        `printf %s '${probeManifest}' > package.json`,
        `${tool} install >&2`,
        "node -p 'require(\"./node_modules/is-number/package.json\").version'",
      ].join(" && ")
    );

    return result.stdout;
  } finally {
    await box.destroy();
  }
};

describe.skipIf(!isSupported)("parity with localProcessSandbox", () => {
  let base = "";

  beforeAll(async () => {
    base = await onHost(
      Effect.gen(function* makeBase() {
        const fs = yield* FileSystem.FileSystem;

        return yield* fs.realPath(
          yield* fs.makeTempDirectory({ prefix: "seatbelt-parity-" })
        );
      })
    );
  });

  afterAll(async () => {
    await onHost(
      Effect.gen(function* removeBase() {
        const fs = yield* FileSystem.FileSystem;

        yield* fs.remove(base, { force: true, recursive: true });
      })
    );
  });

  it.skipIf(!registryReachable || !pnpmOnPath)(
    "installs a dependency with pnpm install when the allow-list has the registry",
    async () => {
      await expect(installWith("pnpm")).resolves.toBe("7.0.0\n");
    }
  );

  it.skipIf(!registryReachable || !bunOnPath)(
    "installs a dependency with bun install when the allow-list has the registry",
    async () => {
      await expect(installWith("bun")).resolves.toBe("7.0.0\n");
    }
  );

  it("puts a new workspace in a baseDir behind a link that no command can change, such as /tmp", async () => {
    const temp = "/tmp";

    const box = await nativeSandbox({ baseDir: temp }).create({});

    try {
      const workspace = await output(box, 'printf %s "$(pwd -P)"');

      const realTemp = await onHost(
        Effect.gen(function* resolveTemp() {
          const fs = yield* FileSystem.FileSystem;

          return yield* fs.realPath(temp);
        })
      );

      expect(
        workspace.startsWith(`${realTemp}/tanstack-sandbox-`)
      ).toBeTruthy();
    } finally {
      await box.destroy();
    }
  });

  it("keeps a new workspace on destroy() with removeOnDestroy: false, but not its home and temp folders, and resumes it with its files in a new provider", async () => {
    const options = { baseDir: base, removeOnDestroy: false };

    const box = await nativeSandbox(options).create({});

    const folders = await output(
      box,
      'echo kept > kept.txt; pwd -P; echo "$HOME"; echo "$TMPDIR"'
    );

    const [workspace = "", home = "", temp = ""] = folders.split("\n");

    await box.destroy();

    await expect(exists(`${workspace}/kept.txt`)).resolves.toBeTruthy();

    await expect(exists(home)).resolves.toBeFalsy();

    await expect(exists(temp)).resolves.toBeFalsy();

    const resumed = await nativeSandbox(options).resume({ id: box.id });

    try {
      await expect(
        resumed?.process.exec("cat kept.txt")
      ).resolves.toMatchObject({ stdout: "kept\n" });
    } finally {
      await resumed?.destroy();
    }
  });

  it("gives a command the passEnv variables of the host and no other, and scrubEnv names from no source", async () => {
    const box = await nativeSandbox({
      passEnv: ["VITEST_POOL_ID"],
      scrubEnv: ["FROM_CREATE", "FROM_SET", "FROM_CALL"],
    }).create({ env: { FROM_CREATE: "c", KEPT: "k" } });

    try {
      await box.env.set({ FROM_SET: "s" });

      const names = ["VITEST", "FROM_CREATE", "FROM_SET", "FROM_CALL"];
      const shown = [...names.map(unset), "$KEPT", "$VITEST_POOL_ID"].join(" ");

      const result = await box.process.exec(`echo "${shown}"`, {
        env: { FROM_CALL: "x" },
      });

      expect(result.stdout).toMatch(/^none none none none k \d+\n$/u);
    } finally {
      await box.destroy();
    }
  });

  it("gives a command its folder, its input and the variables of create(), env.set() and the call", async () => {
    const box = await nativeSandbox().create({ env: { MADE: "made" } });

    const print = 'echo "$MADE $LATER $CALLED $(basename $PWD)"; cat';

    try {
      await box.fs.mkdir("sub");

      await box.env.set({ LATER: "later" });

      const options = { cwd: "/workspace/sub", env: { CALLED: "called" } };

      const child = await box.process.spawn(`${print}; cat >&2`, options);

      await child.stdin.write("typed ");

      await child.stdin.write("twice");

      await child.stdin.end();

      const [ran, stdout, exitCode] = await Promise.all([
        box.process.exec(print, options),
        textUntil(child, "twice"),
        child.wait(),
      ]);

      expect([ran.stdout, stdout, exitCode]).toStrictEqual([
        "made later called sub\n",
        "made later called sub\ntyped twice",
        0,
      ]);
    } finally {
      await box.destroy();
    }
  });

  it("ends a command on kill() with its signal, on abort, and on destroy() also when it ignores SIGTERM, and runs none after it", async () => {
    const box = await nativeSandbox().create({});

    const wait = "echo $$; exec sleep 300";
    const controller = new AbortController();
    const { signal } = controller;

    try {
      const children = await Promise.all(
        [{}, {}, {}, { signal }].map(
          async (options) => await box.process.spawn(wait, options)
        )
      );

      const printed = await Promise.all(
        children.map(async (child) => await textUntil(child, "\n"))
      );

      const pidsOf = async (texts: readonly string[]) => {
        const found = await Promise.all(
          texts.map(async (text) => await hostPidsOf(box, text))
        );

        return Arr.dedupe(found.flat());
      };

      const pids = await pidsOf(printed);

      const stubborn = await box.process.spawn(`trap "" TERM; ${wait}`);

      const others = await pidsOf([await textUntil(stubborn, "\n")]);

      const aborted = box.process.exec(`(${wait}) > pid`, { signal });

      await expect
        .poll(async () => await output(box, "cat pid"))
        .toMatch(/\d\n/u);

      const abortedPids = await pidsOf([await box.fs.read("pid")]);

      pids.push(
        ...abortedPids.filter((pid) => ![...pids, ...others].includes(pid))
      );

      expect(pids.filter(isRunning)).toHaveLength(children.length + 1);

      await children[0]?.kill();

      await children[1]?.kill("SIGINT");

      await children[2]?.kill(9);

      controller.abort();

      await expect(aborted).rejects.toThrow(/abort/iu);

      await expect(
        Promise.all(children.map(async (child) => await child.wait()))
      ).resolves.toStrictEqual([143, 130, 137, 143]);

      await expect.poll(() => pids.filter(isRunning)).toStrictEqual([]);

      await box.destroy();

      await expect(stubborn.wait()).resolves.toBe(137);
    } finally {
      await box.destroy();
    }

    await Promise.all(
      [
        box.process.exec("true"),
        box.process.spawn("true"),
        box.fs.exists("."),
        box.fs.watch?.(".", () => {}),
      ].map(async (call) => {
        await expect(call).rejects.toThrow(/was destroyed$/u);
      })
    );
  });

  it("refuses every call on a handle whose destroy() could not remove the folders, and removes them with the next destroy()", async () => {
    const box = await nativeSandbox({ baseDir: base }).create({});

    const stuck = `${box.id}/home/stuck`;

    await box.process.exec(': > "$HOME/stuck"');

    await expect(exitOnHost(native.lock('"$1"'), stuck)).resolves.toBe(0);

    try {
      await expect(box.destroy()).rejects.toThrow(box.id);

      await Promise.all(
        [
          box.process.exec("true"),
          box.process.spawn("true"),
          box.fs.exists("."),
          box.fs.watch?.(".", () => {}),
        ].map(async (call) => {
          await expect(call).rejects.toThrow(/was destroyed$/u);
        })
      );
    } finally {
      await exitOnHost(native.unlock('"$1"'), stuck);
    }

    await box.destroy();

    await expect(exists(box.id)).resolves.toBeFalsy();
  });

  it.each(endingSignals)(
    "gives a command that SIG%s ended the exit code that a shell gives on this system, and ends one on kill() with the number of that signal",
    async (signal) => {
      const box = await nativeSandbox().create({});

      try {
        const inShell = Number(
          await output(box, `sh -c 'kill -${signal} $$'; echo $?`)
        );

        const { exitCode } = await box.process.exec(`kill -${signal} $$`);

        const child = await box.process.spawn("echo started; exec sleep 300");

        await textUntil(child, "started\n");

        await child.kill(inShell - 128);

        expect([exitCode, await child.wait()]).toStrictEqual([
          inShell,
          inShell,
        ]);
      } finally {
        await box.destroy();
      }
    }
  );

  it("numbers its signals as the system does, and knows every signal that the system names", async () => {
    const box = await nativeSandbox().create({});

    try {
      const listed = await output(
        box,
        `perl -MConfig -e 'my @names = split " ", $Config{sig_name}; my @numbers = split " ", $Config{sig_num}; print "SIG$names[$_] $numbers[$_]\\n" for 0..$#names'`
      );

      const system = Record.fromEntries(
        listed
          .trim()
          .split("\n")
          .map((line) => {
            const [name = "", number = ""] = line.split(" ");

            return [name, Number(number)] as const;
          })
      );

      const named = pipe(
        system,
        Record.filter(
          (_number, name) => !/^SIG(?:ZERO|NUM\d+|RTMIN|RTMAX)$/u.test(name)
        ),
        Record.values,
        Arr.dedupe
      );

      const known = Record.values(signalNumbers);

      expect({
        differing: Record.toEntries(signalNumbers).filter(
          ([name, number]) =>
            Option.getOrUndefined(Record.get(system, name)) !== number
        ),
        missing: named.filter((number) => !known.includes(number)),
      }).toStrictEqual({ differing: [], missing: [] });
    } finally {
      await box.destroy();
    }
  });

  it("sends nothing on kill(0), which only checks that the command runs, as in localProcessSandbox", async () => {
    const box = await nativeSandbox().create({});

    try {
      const child = await box.process.spawn("echo started; exec sleep 300");

      await textUntil(child, "started\n");

      await child.kill(0);

      await child.kill("SIGKILL");

      await expect(child.wait()).resolves.toBe(137);
    } finally {
      await box.destroy();
    }
  });

  it.skipIf(!isLinux)(
    "ends a command on kill() with the number 40, a real-time signal of Linux without a name, with the exit code 168 that bubblewrap gives as a shell does",
    async () => {
      const box = await nativeSandbox().create({});

      try {
        const child = await box.process.spawn("echo started; exec sleep 300");

        await textUntil(child, "started\n");

        await child.kill(40);

        await expect(child.wait()).resolves.toBe(168);
      } finally {
        await box.destroy();
      }
    }
  );

  it.each([-1, 1.5, isLinux ? 65 : 32])(
    "rejects kill() with the number %d, which the system takes as no signal, and sends no signal",
    async (number) => {
      const box = await nativeSandbox().create({});

      try {
        const child = await box.process.spawn("echo started; exec sleep 300");

        await textUntil(child, "started\n");

        await expect(child.kill(number)).rejects.toThrow(
          `no signal with the number ${number}`
        );

        await child.kill("SIGKILL");

        await expect(child.wait()).resolves.toBe(137);
      } finally {
        await box.destroy();
      }
    }
  );

  it.skipIf(isLinux)(
    "ends a command on kill() with the number 7 of SIGEMT on macOS, which Node.js does not name, with the exit code 0 as in localProcessSandbox",
    async () => {
      const box = await nativeSandbox().create({});

      try {
        const child = await box.process.spawn("echo started; exec sleep 300");

        await textUntil(child, "started\n");

        await child.kill(7);

        await expect(child.wait()).resolves.toBe(0);
      } finally {
        await box.destroy();
      }
    }
  );

  it.each(["SIGBREAK", isLinux ? "SIGINFO" : "SIGPWR"] as const)(
    "rejects kill() with the name %s, which names no signal on this system, and sends no signal",
    async (name) => {
      const box = await nativeSandbox().create({});

      try {
        const child = await box.process.spawn("echo started; exec sleep 300");

        await textUntil(child, "started\n");

        await expect(child.kill(name)).rejects.toThrow(
          `no signal with the name ${name}`
        );

        await child.kill("SIGKILL");

        await expect(child.wait()).resolves.toBe(137);
      } finally {
        await box.destroy();
      }
    }
  );

  it("keeps a byte order mark at the start of a file in fs.read() and in the output of exec(), but not in the streams of spawn()", async () => {
    const box = await nativeSandbox().create({});

    const text = "\uFEFFfirst\uFEFFsecond\n";

    try {
      await box.fs.write("marked.txt", text);

      const read = await box.fs.read("marked.txt");

      const { stderr, stdout } = await box.process.exec(
        "cat marked.txt; cat marked.txt >&2"
      );

      const child = await box.process.spawn("cat marked.txt");

      expect({
        spawned: await textUntil(child, "\n"),
        read,
        stderr,
        stdout,
      }).toStrictEqual({
        read: text,
        spawned: text.slice(1),
        stderr: text,
        stdout: text,
      });
    } finally {
      await box.destroy();
    }
  });

  it("reports file events through fs.watch, which TanStack's watchWorkspace uses", async () => {
    const box = await nativeSandbox().create({});

    const events: string[] = [];

    try {
      expect(box.fs.watch).toBeDefined();

      await watchWorkspace(box, {
        onEvent: (event) => {
          events.push(`${event.type} ${event.path}`);
        },
        root: "/workspace",
      });

      await box.process.exec("mkdir -p sub && echo x > sub/new.txt");

      await expect
        .poll(() => events)
        .toContain("create /workspace/sub/new.txt");
    } finally {
      await box.destroy();
    }
  });

  it("stops fs.watch events after stop(), and refuses to watch a missing path", async () => {
    const box = await nativeSandbox().create({});

    const seen: string[] = [];

    try {
      const watcher = await box.fs.watch?.("/workspace/", (event) => {
        seen.push(`${event.type} ${event.path}`);
      });

      await box.process.exec("echo a > a.txt");

      await expect.poll(() => seen).toContain("rename /workspace/a.txt");

      await watcher?.stop();

      const before = seen.length;

      await box.process.exec("echo b > b.txt; sleep 0.3");

      expect(seen).toHaveLength(before);

      await expect(box.fs.watch?.("missing", () => {})).rejects.toThrow(
        /watch "missing" failed/u
      );
    } finally {
      await box.destroy();
    }
  });

  it("resumes a sandbox in the system temp folder by its id", async () => {
    const box = await nativeSandbox().create({});

    const resumed = await nativeSandbox().resume({ id: box.id });

    try {
      expect(resumed?.workspaceRoot).toBe(box.workspaceRoot);
    } finally {
      await resumed?.destroy();

      await box.destroy();
    }
  });

  it("resumes and removes only its own folders in baseDir", async () => {
    const baseDir = `${base}/owned`;
    const provider = nativeSandbox({ baseDir });

    const elsewhere = await nativeSandbox({
      baseDir: `${base}/elsewhere`,
    }).create({});

    const decoys = await onHost(
      Effect.gen(function* makeDecoys() {
        const fs = yield* FileSystem.FileSystem;
        const foreign = `${baseDir}/keep-me`;
        const linked = `${baseDir}/tanstack-sandbox-Link01`;

        yield* fs.makeDirectory(foreign, { recursive: true });

        yield* fs.symlink(foreign, linked);

        return [
          elsewhere.id,
          foreign,
          linked,
          `${baseDir}/tanstack-sandbox-AbC123/../keep-me`,
          "tanstack-sandbox-AbC123",
        ];
      })
    );

    const resumed = await Promise.all(
      decoys.map(async (id) => await provider.resume({ id }))
    );

    await Promise.all(
      decoys.map(async (id) => {
        await provider.destroy({ id });
      })
    );

    expect(resumed).toStrictEqual(decoys.map(() => null));

    await expect(
      Promise.all(decoys.slice(0, 3).map(exists))
    ).resolves.toStrictEqual([true, true, true]);

    await elsewhere.destroy();
  });

  it.skipIf(isLinux)(
    "resumes a sandbox with keychain: true without following a link that a command planted in its home",
    async () => {
      const options = {
        baseDir: `${base}/keychain`,
        keychain: true,
        removeOnDestroy: false,
      };

      const victim = `${base}/keychain-victim`;

      await onHost(
        Effect.gen(function* makeVictim() {
          const fs = yield* FileSystem.FileSystem;

          yield* fs.makeDirectory(victim, { recursive: true });
        })
      );

      const box = await nativeSandbox(options).create({});

      await box.process.exec(
        `rm -rf "$HOME/Library" && ln -s '${victim}' "$HOME/Library"`
      );

      const resumed = await nativeSandbox(options)
        .resume({ id: box.id })
        .catch(() => null);

      const linked = await exists(`${victim}/Keychains`);

      await resumed?.destroy();

      await box.destroy();

      expect(linked).toBeFalsy();
    }
  );

  it("maps a path in the sandbox home onto that home", async () => {
    const box = await nativeSandbox().create({});

    try {
      const home = await output(box, 'printf %s "$HOME"');

      await box.fs.write(`${home}/note.txt`, "from the host");

      await expect(output(box, 'cat "$HOME/note.txt"')).resolves.toBe(
        "from the host"
      );
    } finally {
      await box.destroy();
    }
  });
});
