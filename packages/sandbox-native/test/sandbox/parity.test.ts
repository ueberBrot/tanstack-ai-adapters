import * as NodeSocket from "@effect/platform-node-shared/NodeSocket";
import { beforeAll, describe, expect, it } from "@effect/vitest";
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
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { signalNumbers } from "../../src/platform/exitStatus.ts";
import {
  isLinux,
  isSupported,
  native,
  nativeSandbox,
} from "../platform.test-utils.ts";
import {
  destroyWhenScopeCloses,
  hostPidsOf,
  hostWithCommands,
  isRunning,
  onHost,
} from "../sandbox.test-utils.ts";

const exists = Effect.fnUntraced(function* exists(path: string) {
  return yield* onHost(
    Effect.gen(function* existsOnHost() {
      const fs = yield* FileSystem.FileSystem;

      return yield* fs.exists(path);
    })
  );
});

const exitOnHost = Effect.fnUntraced(function* exitOnHost(
  script: string,
  path: string
) {
  return yield* ChildProcessSpawner.ChildProcessSpawner.pipe(
    Effect.flatMap((spawner) =>
      spawner.exitCode(ChildProcess.make("/bin/sh", ["-c", script, "sh", path]))
    ),
    Effect.provide(hostWithCommands)
  );
});

const output = async (sandbox: SandboxHandle, command: string) => {
  const { stdout } = await sandbox.process.exec(command);

  return stdout;
};

const textUntil = Effect.fnUntraced(function* textUntil(
  { stdout }: SpawnHandle,
  end: string
) {
  return yield* Stream.fromAsyncIterable(stdout, identity).pipe(
    Stream.scan(
      () => "",
      (text, part) => text + part
    ),
    Stream.takeUntil((text) => text.endsWith(end)),
    Stream.runLast,
    Effect.map(Option.getOrElse(() => ""))
  );
});

const unset = (name: string) => ["${", name, "-none}"].join("");

const EnvValue = Schema.Array(
  Schema.Literals(["v", " ", "'", '"', "\n", "$HOME", "=", "é", "😀", "\\"])
).check(Schema.isMaxLength(8));

const EnvChanges = Schema.Struct({
  create: EnvValue,
  set: Schema.optionalKey(EnvValue),
  exec: EnvValue,
  spawn: EnvValue,
});

const tokenPair = (value: string) => ({ TOKEN: value, TOKEN_COPY: value });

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

const registryReachable =
  isSupported &&
  (await Effect.runPromise(
    onHost(
      NodeSocket.makeNet({
        host: registry,
        openTimeout: "3 seconds",
        port: 443,
      }).pipe(
        Effect.scoped,
        Effect.as(true),
        Effect.orElseSucceed(() => false)
      )
    )
  ));

const onPathInSandbox = async (tool: string) =>
  registryReachable
    ? await isOnPathInSandbox(tool).then(Result.succeed).catch(Result.fail)
    : Result.succeed(false);

const isMissing = <E>(onPath: Result.Result<boolean, E>) =>
  Result.isSuccess(onPath) && !onPath.success;

const pnpmOnPath = await onPathInSandbox("pnpm");

const bunOnPath = await onPathInSandbox("bun");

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

const allRefused = async (calls: readonly (Promise<unknown> | undefined)[]) => {
  await Promise.all(
    calls.map(async (call) => {
      await expect(call).rejects.toThrow(/was destroyed$/u);
    })
  );
};

describe.skipIf(!isSupported)("parity with localProcessSandbox", () => {
  let base = "";

  beforeAll(
    Effect.fnUntraced(function* setUp() {
      base = yield* onHost(
        Effect.gen(function* makeBase() {
          const fs = yield* FileSystem.FileSystem;

          return yield* fs.realPath(
            yield* fs.makeTempDirectory({ prefix: "seatbelt-parity-" })
          );
        })
      );

      yield* Effect.addFinalizer(() =>
        onHost(
          Effect.gen(function* removeBase() {
            const fs = yield* FileSystem.FileSystem;

            yield* fs.remove(base, { force: true, recursive: true });
          })
        ).pipe(Effect.orDie)
      );
    })
  );

  it.live.skipIf(!registryReachable || isMissing(pnpmOnPath))(
    "installs a dependency with pnpm install when the allow-list has the registry",
    Effect.fnUntraced(function* installsWithPnpm() {
      yield* Effect.fromResult(pnpmOnPath);

      expect(yield* Effect.promise(async () => await installWith("pnpm"))).toBe(
        "7.0.0\n"
      );
    })
  );

  it.live.skipIf(!registryReachable || isMissing(bunOnPath))(
    "installs a dependency with bun install when the allow-list has the registry",
    Effect.fnUntraced(function* installsWithBun() {
      yield* Effect.fromResult(bunOnPath);

      expect(yield* Effect.promise(async () => await installWith("bun"))).toBe(
        "7.0.0\n"
      );
    })
  );

  it.live(
    "puts a new workspace in a baseDir behind a link that no command can change, such as /tmp",
    Effect.fnUntraced(function* putsANewWorkspace() {
      const temp = "/tmp";

      const box = yield* destroyWhenScopeCloses(
        async () => await nativeSandbox({ baseDir: temp }).create({})
      );

      const workspace = yield* Effect.promise(
        async () => await output(box, 'printf %s "$(pwd -P)"')
      );

      const realTemp = yield* onHost(
        Effect.gen(function* resolveTemp() {
          const fs = yield* FileSystem.FileSystem;

          return yield* fs.realPath(temp);
        })
      );

      expect(
        workspace.startsWith(`${realTemp}/tanstack-sandbox-`)
      ).toBeTruthy();
    })
  );

  it.live(
    "keeps a new workspace on destroy() with removeOnDestroy: false, but not its home and temp folders, and resumes it with its files in a new provider",
    Effect.fnUntraced(function* keepsANewWorkspace() {
      const options = { baseDir: base, removeOnDestroy: false };

      const box = yield* Effect.promise(
        async () => await nativeSandbox(options).create({})
      );

      const folders = yield* Effect.promise(
        async () =>
          await output(
            box,
            'echo kept > kept.txt; pwd -P; echo "$HOME"; echo "$TMPDIR"'
          )
      );

      const [workspace = "", home = "", temp = ""] = folders.split("\n");

      yield* Effect.promise(async () => {
        await box.destroy();
      });

      expect(yield* exists(`${workspace}/kept.txt`)).toBeTruthy();

      expect(yield* exists(home)).toBeFalsy();

      expect(yield* exists(temp)).toBeFalsy();

      const resumed = yield* destroyWhenScopeCloses(
        async () => await nativeSandbox(options).resume({ id: box.id })
      );

      expect(
        yield* Effect.promise(
          async () => await resumed?.process.exec("cat kept.txt")
        )
      ).toMatchObject({ stdout: "kept\n" });
    })
  );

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

  it.live.prop(
    "keeps denied names out of exec and spawn and confines each call's environment to that command",
    [EnvChanges],
    ([changes]) =>
      Effect.gen(function* commandEnvironments() {
        const created = changes.create.join("");
        const saved = changes.set?.join("") ?? created;
        const exec = changes.exec.join("");
        const spawn = changes.spawn.join("");

        const box = yield* destroyWhenScopeCloses(
          async () =>
            await nativeSandbox({
              passEnv: ["VITEST_POOL_ID"],
              secrets: { deny: { env: ["TOKEN", "VITEST_POOL_ID"] } },
            }).create({ env: tokenPair(created) })
        );

        if (changes.set !== undefined) {
          yield* Effect.promise(async () => {
            await box.env.set(tokenPair(saved));
          });
        }

        const command = `printf '%s|%s|%s!' "${unset("VITEST_POOL_ID")}" "${unset("TOKEN")}" "${unset("TOKEN_COPY")}"`;

        const child = yield* Effect.promise(
          async () =>
            await box.process.spawn(command, {
              env: tokenPair(spawn),
            })
        );

        const [spawned, code, ran] = yield* Effect.all(
          [
            textUntil(child, "!"),
            Effect.promise(async () => await child.wait()),
            Effect.promise(
              async () =>
                await box.process.exec(command, {
                  env: tokenPair(exec),
                })
            ),
          ],
          { concurrency: "unbounded" }
        );

        const later = yield* Effect.promise(
          async () => await output(box, command)
        );

        expect([spawned, code, ran.stdout, ran.exitCode, later]).toStrictEqual([
          `none|none|${spawn}!`,
          0,
          `none|none|${exec}!`,
          0,
          `none|none|${saved}!`,
        ]);
      }),
    { arbitrary: { runs: 8 } }
  );

  it.live(
    "gives a command its folder, its input and the variables of create(), env.set() and the call",
    Effect.fnUntraced(function* givesACommandIts() {
      const box = yield* destroyWhenScopeCloses(
        async () => await nativeSandbox().create({ env: { MADE: "made" } })
      );

      const print = 'echo "$MADE $LATER $CALLED $(basename $PWD)"; cat';

      yield* Effect.promise(async () => {
        await box.fs.mkdir("sub");
      });

      yield* Effect.promise(async () => {
        await box.env.set({ LATER: "later" });
      });

      const options = { cwd: "/workspace/sub", env: { CALLED: "called" } };

      const child = yield* Effect.promise(
        async () => await box.process.spawn(`${print}; cat >&2`, options)
      );

      yield* Effect.promise(async () => {
        await child.stdin.write("typed ");
      });

      yield* Effect.promise(async () => {
        await child.stdin.write("twice");
      });

      yield* Effect.promise(async () => {
        await child.stdin.end();
      });

      const [ran, stdout, exitCode] = yield* Effect.all(
        [
          Effect.promise(async () => await box.process.exec(print, options)),
          textUntil(child, "twice"),
          Effect.promise(async () => await child.wait()),
        ],
        { concurrency: "unbounded" }
      );

      expect([ran.stdout, stdout, exitCode]).toStrictEqual([
        "made later called sub\n",
        "made later called sub\ntyped twice",
        0,
      ]);
    })
  );

  it.live(
    "ends a command on kill() with its signal, on abort, and on destroy() also when it ignores SIGTERM, and runs none after it",
    Effect.fnUntraced(function* endsACommandOn() {
      const box = yield* destroyWhenScopeCloses(
        async () => await nativeSandbox().create({})
      );

      const wait = "echo $$; exec sleep 300";
      const controller = new AbortController();
      const { signal } = controller;

      const children = yield* Effect.promise(
        async () =>
          await Promise.all(
            [{}, {}, {}, { signal }].map(
              async (options) => await box.process.spawn(wait, options)
            )
          )
      );

      const printed = yield* Effect.forEach(
        children,
        (child) => textUntil(child, "\n"),
        { concurrency: "unbounded" }
      );

      const pidsOf = Effect.fnUntraced(function* pidsOf(
        texts: readonly string[]
      ) {
        const found = yield* Effect.forEach(
          texts,
          (text) => hostPidsOf(box, text),
          { concurrency: "unbounded" }
        );

        return Arr.dedupe(found.flat());
      });

      const pids = yield* pidsOf(printed);

      const stubborn = yield* Effect.promise(
        async () => await box.process.spawn(`trap "" TERM; ${wait}`)
      );

      const others = yield* pidsOf([yield* textUntil(stubborn, "\n")]);

      const aborted = box.process.exec(`(${wait}) > pid`, { signal });

      yield* Effect.promise(async () => {
        await expect
          .poll(async () => await output(box, "cat pid"))
          .toMatch(/\d\n/u);
      });

      const abortedPids = yield* pidsOf([
        yield* Effect.promise(async () => await box.fs.read("pid")),
      ]);

      pids.push(
        ...abortedPids.filter((pid) => ![...pids, ...others].includes(pid))
      );

      expect(pids.filter(isRunning)).toHaveLength(children.length + 1);

      yield* Effect.promise(async () => {
        await children[0]?.kill();
      });

      yield* Effect.promise(async () => {
        await children[1]?.kill("SIGINT");
      });

      yield* Effect.promise(async () => {
        await children[2]?.kill(9);
      });

      controller.abort();

      yield* Effect.promise(async () => {
        await expect(aborted).rejects.toThrow(/abort/iu);
      });

      expect(
        yield* Effect.promise(
          async () =>
            await Promise.all(children.map(async (child) => await child.wait()))
        )
      ).toStrictEqual([143, 130, 137, 143]);

      yield* Effect.promise(async () => {
        await expect.poll(() => pids.filter(isRunning)).toStrictEqual([]);
      });

      yield* Effect.promise(async () => {
        await box.destroy();
      });

      expect(yield* Effect.promise(async () => await stubborn.wait())).toBe(
        137
      );

      yield* Effect.promise(async () => {
        await allRefused([
          box.process.exec("true"),
          box.process.spawn("true"),
          box.fs.exists("."),
          box.fs.watch?.(".", () => {}),
        ]);
      });
    })
  );

  it.live(
    "refuses every call on a handle whose destroy() could not remove the folders, and removes them with the next destroy()",
    Effect.fnUntraced(function* refusesEveryCallOn() {
      const box = yield* Effect.promise(
        async () => await nativeSandbox({ baseDir: base }).create({})
      );

      const stuck = `${box.id}/home/stuck`;

      yield* Effect.promise(async () => {
        await box.process.exec(': > "$HOME/stuck"');
      });

      expect(yield* exitOnHost(native.lock('"$1"'), stuck)).toBe(0);

      yield* Effect.promise(async () => {
        await expect(box.destroy()).rejects.toThrow(box.id);

        await allRefused([
          box.process.exec("true"),
          box.process.spawn("true"),
          box.fs.exists("."),
          box.fs.watch?.(".", () => {}),
        ]);
      }).pipe(
        Effect.ensuring(
          exitOnHost(native.unlock('"$1"'), stuck).pipe(Effect.orDie)
        )
      );

      yield* Effect.promise(async () => {
        await box.destroy();
      });

      expect(yield* exists(box.id)).toBeFalsy();
    })
  );

  it.live.each(
    Arr.chunksOf(endingSignals, 4).map((signals) => ({
      names: signals.join(", "),
      signals,
    }))
  )(
    "gives a command that $names ended the exit code that a shell gives on this system, and ends one on kill() with the number of that signal",
    Effect.fnUntraced(function* givesACommandThat({ signals }) {
      const box = yield* destroyWhenScopeCloses(
        async () => await nativeSandbox().create({})
      );

      const inShell = yield* Effect.promise(
        async () =>
          await output(
            box,
            `for signal in ${signals.join(" ")}; do sh -c "kill -$signal \\$\\$"; echo $?; done`
          )
      );

      const codes = inShell.trim().split("\n").map(Number);

      const ended = yield* Effect.forEach(
        Arr.zip(signals, codes),
        Effect.fnUntraced(function* each([signal, code]: readonly [
          string,
          number,
        ]) {
          const { exitCode } = yield* Effect.promise(
            async () => await box.process.exec(`kill -${signal} $$`)
          );

          const child = yield* Effect.promise(
            async () => await box.process.spawn("echo started; exec sleep 300")
          );

          yield* textUntil(child, "started\n");

          yield* Effect.promise(async () => {
            await child.kill(code - 128);
          });

          return {
            exitCode,
            signal,
            killed: yield* Effect.promise(async () => await child.wait()),
          };
        })
      );

      expect(ended).toStrictEqual(
        signals.map((signal, index) => ({
          exitCode: codes[index],
          killed: codes[index],
          signal,
        }))
      );
    })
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

  it.live(
    "sends nothing on kill(0), which only checks that the command runs, as in localProcessSandbox",
    Effect.fnUntraced(function* sendsNothingOnKill() {
      const box = yield* destroyWhenScopeCloses(
        async () => await nativeSandbox().create({})
      );

      const child = yield* Effect.promise(
        async () => await box.process.spawn("echo started; exec sleep 300")
      );

      yield* textUntil(child, "started\n");

      yield* Effect.promise(async () => {
        await child.kill(0);
      });

      yield* Effect.promise(async () => {
        await child.kill("SIGKILL");
      });

      expect(yield* Effect.promise(async () => await child.wait())).toBe(137);
    })
  );

  it.live.skipIf(!isLinux)(
    "ends a command on kill() with the number 40, a real-time signal of Linux without a name, with the exit code 168 that bubblewrap gives as a shell does",
    Effect.fnUntraced(function* endsACommandOn() {
      const box = yield* destroyWhenScopeCloses(
        async () => await nativeSandbox().create({})
      );

      const child = yield* Effect.promise(
        async () => await box.process.spawn("echo started; exec sleep 300")
      );

      yield* textUntil(child, "started\n");

      yield* Effect.promise(async () => {
        await child.kill(40);
      });

      expect(yield* Effect.promise(async () => await child.wait())).toBe(168);
    })
  );

  it.live.each([-1, 1.5, isLinux ? 65 : 32])(
    "rejects kill() with the number %d, which the system takes as no signal, and sends no signal",
    Effect.fnUntraced(function* rejectsKillWithThe(number) {
      const box = yield* destroyWhenScopeCloses(
        async () => await nativeSandbox().create({})
      );

      const child = yield* Effect.promise(
        async () => await box.process.spawn("echo started; exec sleep 300")
      );

      yield* textUntil(child, "started\n");

      yield* Effect.promise(async () => {
        await expect(child.kill(number)).rejects.toThrow(
          `no signal with the number ${number}`
        );
      });

      yield* Effect.promise(async () => {
        await child.kill("SIGKILL");
      });

      expect(yield* Effect.promise(async () => await child.wait())).toBe(137);
    })
  );

  it.live.skipIf(isLinux)(
    "ends a command on kill() with the number 7 of SIGEMT on macOS, which Node.js does not name, with the exit code 0 as in localProcessSandbox",
    Effect.fnUntraced(function* endsACommandOn() {
      const box = yield* destroyWhenScopeCloses(
        async () => await nativeSandbox().create({})
      );

      const child = yield* Effect.promise(
        async () => await box.process.spawn("echo started; exec sleep 300")
      );

      yield* textUntil(child, "started\n");

      yield* Effect.promise(async () => {
        await child.kill(7);
      });

      expect(yield* Effect.promise(async () => await child.wait())).toBe(0);
    })
  );

  it.live.each(["SIGBREAK", isLinux ? "SIGINFO" : "SIGPWR"] as const)(
    "rejects kill() with the name %s, which names no signal on this system, and sends no signal",
    Effect.fnUntraced(function* rejectsKillWithThe(name) {
      const box = yield* destroyWhenScopeCloses(
        async () => await nativeSandbox().create({})
      );

      const child = yield* Effect.promise(
        async () => await box.process.spawn("echo started; exec sleep 300")
      );

      yield* textUntil(child, "started\n");

      yield* Effect.promise(async () => {
        await expect(child.kill(name)).rejects.toThrow(
          `no signal with the name ${name}`
        );
      });

      yield* Effect.promise(async () => {
        await child.kill("SIGKILL");
      });

      expect(yield* Effect.promise(async () => await child.wait())).toBe(137);
    })
  );

  it.live(
    "keeps a byte order mark at the start of a file in fs.read() and in the output of exec(), but not in the streams of spawn()",
    Effect.fnUntraced(function* keepsAByteOrder() {
      const box = yield* destroyWhenScopeCloses(
        async () => await nativeSandbox().create({})
      );

      const text = "\uFEFFfirst\uFEFFsecond\n";

      yield* Effect.promise(async () => {
        await box.fs.write("marked.txt", text);
      });

      const read = yield* Effect.promise(
        async () => await box.fs.read("marked.txt")
      );

      const { stderr, stdout } = yield* Effect.promise(
        async () => await box.process.exec("cat marked.txt; cat marked.txt >&2")
      );

      const child = yield* Effect.promise(
        async () => await box.process.spawn("cat marked.txt")
      );

      expect({
        spawned: yield* textUntil(child, "\n"),
        read,
        stderr,
        stdout,
      }).toStrictEqual({
        read: text,
        spawned: text.slice(1),
        stderr: text,
        stdout: text,
      });
    })
  );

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

  it.live(
    "resumes and removes only its own folders in baseDir",
    Effect.fnUntraced(function* resumesAndRemovesOnly() {
      const baseDir = `${base}/owned`;
      const provider = nativeSandbox({ baseDir });

      const elsewhere = yield* Effect.promise(
        async () =>
          await nativeSandbox({
            baseDir: `${base}/elsewhere`,
          }).create({})
      );

      const decoys = yield* onHost(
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

      const resumed = yield* Effect.promise(
        async () =>
          await Promise.all(
            decoys.map(async (id) => await provider.resume({ id }))
          )
      );

      yield* Effect.promise(async () => {
        await Promise.all(
          decoys.map(async (id) => {
            await provider.destroy({ id });
          })
        );
      });

      expect(resumed).toStrictEqual(decoys.map(() => null));

      expect(
        yield* Effect.forEach(decoys.slice(0, 3), (id) => exists(id), {
          concurrency: "unbounded",
        })
      ).toStrictEqual([true, true, true]);

      yield* Effect.promise(async () => {
        await elsewhere.destroy();
      });
    })
  );

  it.live.skipIf(isLinux)(
    "resumes a sandbox with keychain: true without following a link that a command planted in its home",
    Effect.fnUntraced(function* resumesASandboxWith() {
      const options = {
        baseDir: `${base}/keychain`,
        keychain: true,
        removeOnDestroy: false,
      };

      const victim = `${base}/keychain-victim`;

      yield* onHost(
        Effect.gen(function* makeVictim() {
          const fs = yield* FileSystem.FileSystem;

          yield* fs.makeDirectory(victim, { recursive: true });
        })
      );

      const box = yield* Effect.promise(
        async () => await nativeSandbox(options).create({})
      );

      yield* Effect.promise(async () => {
        await box.process.exec(
          `rm -rf "$HOME/Library" && ln -s '${victim}' "$HOME/Library"`
        );
      });

      const resumed = yield* Effect.promise(
        async () =>
          await nativeSandbox(options)
            .resume({ id: box.id })
            .catch(() => null)
      );

      const linked = yield* exists(`${victim}/Keychains`);

      yield* Effect.promise(async () => {
        await resumed?.destroy();
      });

      yield* Effect.promise(async () => {
        await box.destroy();
      });

      expect(linked).toBeFalsy();
    })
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
