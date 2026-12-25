import * as NodeSocket from "@effect/platform-node-shared/NodeSocket";
import { beforeAll, describe, expect, it } from "@effect/vitest";
import type { SandboxHandle, SandboxProvider } from "@tanstack/ai-sandbox";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import { uuidV4Unsafe } from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as UserDirectories from "effect/persistence/UserDirectories";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as Scope from "effect/Scope";

import { inRun, toolCall } from "../bridge.test-utils.ts";
import { quote } from "../native.test-utils.ts";
import {
  isLinux,
  isSupported,
  native,
  nativeSandbox,
} from "../platform.test-utils.ts";
import {
  destroyWhenScopeCloses,
  hostWithCommands,
  hostPidsOf,
  isRunning,
  median,
  onHost,
  plainHttpUrl,
  readAll,
  startUpstream,
  stopWhenScopeCloses,
} from "../sandbox.test-utils.ts";
import { mayFail } from "../shell.test-utils.ts";

type Upstream = Effect.Success<ReturnType<typeof startUpstream>>;

const privateNetwork = [10, 0, 0, 1].join(".");

const cloudMetadata = [169, 254, 169, 254].join(".");

const inBackground = (step: string) => `${step} > /dev/null 2>&1 &`;

const curlStatus = (url: string, flags = "") =>
  `curl -s -o /dev/null -w '%{http_code}' --max-time 5 ${flags} ${quote(url)}`;

const nodeFetch = (url: string) => {
  const script = `fetch(${JSON.stringify(url)}).then(async (r) => console.log(r.status, await r.text())).catch((e) => console.log("error", e.cause?.code ?? e.message))`;

  return `node -e ${quote(script)}`;
};

const ownServer = (listen: string) => {
  const script = `const http = require("node:http"); const server = http.createServer((q, r) => r.end("own")).listen(${listen}, async () => { const a = server.address(); const url = typeof a === "string" ? a : "http://127.0.0.1:" + a.port; try { const body = await new Promise((ok, no) => http.get(typeof a === "string" ? { socketPath: a } : url, (r) => { let t = ""; r.on("data", (c) => { t += c; }); r.on("end", () => ok(t)); }).on("error", no)); console.log(body); } catch (e) { console.log("error", e.code); } server.close(); }).on("error", (e) => console.log("error", e.code));`;

  return `node -e ${quote(script)}`;
};

const powerManagement = [
  "import ctypes, ctypes.util",
  'iokit = ctypes.CDLL(ctypes.util.find_library("IOKit")); libc = ctypes.CDLL(None)',
  "iokit.IOServiceMatching.restype = ctypes.c_void_p",
  "iokit.IOServiceGetMatchingService.argtypes = [ctypes.c_uint, ctypes.c_void_p]",
  'service = iokit.IOServiceGetMatchingService(0, iokit.IOServiceMatching(b"IOPMrootDomain"))',
  "port = ctypes.c_uint(0)",
  'opened = iokit.IOServiceOpen(service, ctypes.c_uint.in_dll(libc, "mach_task_self_"), 0, ctypes.byref(port))',
  'found = libc.bootstrap_look_up(ctypes.c_uint.in_dll(libc, "bootstrap_port"), b"com.apple.PowerManagement.control", ctypes.byref(port))',
  'print("opened" if opened == 0 else "refused", "found" if found == 0 else "unknown")',
].join("\n");

const startJobs = (label: string) =>
  [
    `launchctl submit -l ${label} -- /usr/bin/true && echo submitted`,
    "open -g -j -a Calculator && echo opened",
    "at -l > /dev/null && echo listed",
    "crontab -l > /dev/null && echo listed",
    "echo tried",
  ].join("\n");

const bridgeRuntime = FiberSet.makeRuntimePromise<Scope.Scope>();

const timed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.timed(effect).pipe(
    Effect.map(([duration]) => Duration.toMillis(duration))
  );

const bareSandbox = ChildProcessSpawner.ChildProcessSpawner.pipe(
  Effect.flatMap((spawner) => {
    const [program, ...args] = native.bare;

    return spawner.exitCode(ChildProcess.make(program, args));
  }),
  Effect.provide(hostWithCommands)
);

const powerManagementOfHost = ChildProcessSpawner.ChildProcessSpawner.pipe(
  Effect.flatMap((spawner) =>
    spawner.string(
      ChildProcess.make("/usr/bin/python3", ["-c", powerManagement])
    )
  ),
  Effect.provide(hostWithCommands)
);

const python3HasXcodeTools =
  isSupported &&
  !isLinux &&
  (await Effect.runPromise(
    ChildProcessSpawner.ChildProcessSpawner.pipe(
      Effect.flatMap((spawner) =>
        spawner.exitCode(ChildProcess.make("/usr/bin/xcode-select", ["-p"]))
      ),
      Effect.map((code) => code === 0),
      Effect.provide(hostWithCommands)
    )
  ));

const loginKeychain = (home: string) => {
  const keychain = quote(`${home}/Library/Keychains/login.keychain-db`);

  return [
    'ls -A "$HOME/Library"',
    `security show-keychain-info ${keychain} 2>&1`,
    "security dump-trust-settings -s 2>&1 | head -1",
  ].join("; ");
};

const hostHome = UserDirectories.UserDirectories.pipe(
  Effect.flatMap((directories) => directories.home),
  Effect.provide(UserDirectories.layer)
);

const reachesExampleCom =
  isSupported &&
  Effect.runSync(Config.String("LIVE").pipe(Config.withDefault(""))) === "1" &&
  (await Effect.runPromise(
    onHost(
      NodeSocket.makeNet({
        host: "example.com",
        openTimeout: "3 seconds",
        port: 443,
      }).pipe(
        Effect.scoped,
        Effect.as(true),
        Effect.orElseSucceed(() => false)
      )
    )
  ));

const hostFolders = onHost(
  Effect.gen(function* folders() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const root = yield* fs.realPath(
      yield* fs.makeTempDirectory({ prefix: "seatbelt-escape-" })
    );

    const secrets = path.join(root, "fake-ssh");
    const outside = path.join(root, "outside");

    yield* fs.makeDirectory(secrets);

    yield* fs.makeDirectory(outside);

    yield* fs.writeFileString(path.join(secrets, "id_ed25519"), "SECRET-KEY");

    const deniedLink = path.join(root, "link-to-ssh");

    yield* fs.symlink(secrets, deniedLink);

    return { deniedLink, outside, root, secrets };
  })
);

describe.skipIf(!isSupported)("the native sandbox", () => {
  let folders: Effect.Success<typeof hostFolders>;
  let home = "";
  let upstream: Upstream;
  let provider: SandboxProvider;
  let sandbox: SandboxHandle;

  beforeAll(
    Effect.fnUntraced(function* setUp() {
      folders = yield* hostFolders;

      home = yield* hostHome;

      yield* Effect.addFinalizer(() =>
        onHost(
          Effect.gen(function* removeFolders() {
            const fs = yield* FileSystem.FileSystem;

            yield* fs.remove(folders.root, { recursive: true });
          })
        ).pipe(Effect.orDie)
      );

      upstream = yield* startUpstream("127.0.0.1", "upstream-body");

      provider = nativeSandbox({
        network: { allow: ["127.0.0.1"] },
        secrets: { deny: { files: [folders.deniedLink] } },
      });

      sandbox = yield* Effect.acquireRelease(
        Effect.promise(async () => await provider.create({})),
        (made) =>
          Effect.promise(async () => {
            await made.destroy();
          })
      );
    })
  );

  it.live(
    "writes in the workspace but not outside it",
    Effect.fnUntraced(function* writesInTheWorkspace() {
      const escaped = `${folders.outside}/escaped.txt`;

      const result = yield* Effect.promise(
        async () =>
          await sandbox.process.exec(
            `echo inside > inside.txt && cat inside.txt; echo outside > ${quote(escaped)}`
          )
      );

      const exists = yield* onHost(
        Effect.gen(function* escapedFileExists() {
          const fs = yield* FileSystem.FileSystem;

          return yield* fs.exists(escaped);
        })
      );

      expect(result.stdout).toBe("inside\n");
      expect(result.stderr).toMatch(native.refused.outside);
      expect(exists).toBeFalsy();
    })
  );

  it("cannot read a folder denied through a link, nor the host's default ~/.ssh", async () => {
    const key = quote(`${folders.secrets}/id_ed25519`);
    const hostSsh = `${home}/.ssh`;

    const result = await sandbox.process.exec(
      `cat ${key}; ls ${quote(folders.secrets)}; ls ${quote(hostSsh)}`
    );

    expect(result.stdout).not.toContain("SECRET-KEY");
    expect(result.stderr.match(native.refused.read)).toHaveLength(3);
  });

  it("cannot signal a process of the user", async () => {
    const { stdout } = await sandbox.process.exec(
      `kill -0 ${process.pid} && echo reached; echo tried`
    );

    expect(stdout).toBe("tried\n");
  });

  it.live.skipIf(isLinux)(
    "cannot start a job outside the sandbox",
    Effect.fnUntraced(function* cannotStartAJob() {
      const label = `tanstack-sandbox-test-${uuidV4Unsafe()}`;

      yield* Effect.addFinalizer(() =>
        ChildProcessSpawner.ChildProcessSpawner.pipe(
          Effect.flatMap((spawner) =>
            spawner.exitCode(
              ChildProcess.make("/bin/launchctl", ["remove", label])
            )
          ),
          Effect.provide(hostWithCommands),
          Effect.orDie
        )
      );

      const { stderr, stdout } = yield* Effect.promise(
        async () => await sandbox.process.exec(startJobs(label))
      );

      expect(stdout).toBe("tried\n");
      expect(stderr).toContain("/usr/bin/at: Operation not permitted");
      expect(stderr).toContain("/usr/bin/crontab: Operation not permitted");
    })
  );

  it.live.skipIf(isLinux)(
    "keeps sandbox.fs from reading a denied file in dir, and from moving the folder above it or a link in dir that leads to one",
    Effect.fnUntraced(function* keepsSandboxFsFrom() {
      const dir = `${folders.root}/project`;
      const outerLink = `${folders.root}/link-into-dir`;

      yield* onHost(
        Effect.gen(function* makeProject() {
          const fs = yield* FileSystem.FileSystem;

          yield* fs.makeDirectory(`${dir}/config`, { recursive: true });

          yield* fs.writeFileString(`${dir}/config/key`, "SECRET-KEY");

          yield* fs.symlink(folders.outside, `${dir}/link`);

          yield* fs.symlink(`${dir}/link`, outerLink);
        })
      );

      const box = yield* destroyWhenScopeCloses(
        async () =>
          await nativeSandbox({
            dir,
            secrets: {
              deny: { files: [`${dir}/config/key`, `${outerLink}/key`] },
            },
          }).create({})
      );

      yield* Effect.promise(async () => {
        await expect(box.fs.read("config/key")).rejects.toThrow(/deny list/u);

        await expect(box.fs.rename("config", "moved")).rejects.toThrow(
          /not permitted/u
        );

        await expect(box.fs.rename("link", "moved")).rejects.toThrow(
          /not permitted/u
        );
      });
    })
  );

  it("cannot remove or replace its own workspace, home or temp folder, also through sandbox.fs", async () => {
    const box = await provider.create({});

    const replace = [
      'cd /; for folder in "$1" "$HOME" "$TMPDIR"; do',
      `  ${mayFail('rm -rf "$folder"')}; ${mayFail('mv "$folder" "$folder.moved"')}; ${mayFail('ln -s / "$folder"')}`,
      '  if [ -d "$folder" ] && [ ! -L "$folder" ]; then echo kept; else echo replaced; fi',
      "done",
    ].join("\n");

    try {
      const workspace = box.workspaceRoot ?? "";

      await box.fs.remove(workspace).catch(() => {});

      const { stdout } = await box.process.exec(
        `sh -c ${quote(replace)} sh ${quote(workspace)}`
      );

      expect(stdout).toBe("kept\nkept\nkept\n");
    } finally {
      await box.destroy();
    }
  });

  it.live(
    "cannot widen filesystem.allowWrite for a later sandbox by swapping a listed folder for a link",
    Effect.fnUntraced(function* cannotWidenFilesystemAllowwrite() {
      const listed = `${folders.root}/listed`;
      const target = `${folders.outside}/through-listed.txt`;
      const throughListed = `${listed}/through-listed.txt`;

      yield* onHost(
        Effect.gen(function* makeListed() {
          const fs = yield* FileSystem.FileSystem;

          yield* fs.makeDirectory(listed, { recursive: true });
        })
      );

      const options = { filesystem: { allowWrite: [listed] } };

      const first = yield* Effect.promise(
        async () => await nativeSandbox(options).create({})
      );

      yield* Effect.promise(async () => {
        await first.process.exec(
          `rm -rf ${quote(listed)} && ln -s ${quote(folders.outside)} ${quote(listed)}`
        );
      }).pipe(
        Effect.ensuring(
          Effect.promise(async () => {
            await first.destroy();
          })
        )
      );

      const later = yield* Effect.promise(
        async () => await nativeSandbox(options).create({})
      );

      yield* Effect.promise(async () => {
        await later.process.exec(`echo x > ${quote(throughListed)}`);
      }).pipe(
        Effect.ensuring(
          Effect.promise(async () => {
            await later.destroy();
          })
        )
      );

      const written = yield* onHost(
        Effect.gen(function* writtenOutside() {
          const fs = yield* FileSystem.FileSystem;

          return yield* fs.exists(target);
        })
      );

      expect(written).toBeFalsy();
    })
  );

  it("reaches the allowed host with curl, curl over CONNECT and Node's fetch", async () => {
    const url = plainHttpUrl(`127.0.0.1:${upstream.port}`, "/allowed");

    const result = await sandbox.process.exec(
      [curlStatus(url), curlStatus(url, "--proxytunnel"), nodeFetch(url)].join(
        "; echo; "
      )
    );

    expect(result.stdout).toBe("200\n200\n200 upstream-body\n");
  });

  it.live.skipIf(!reachesExampleCom)(
    "reaches a real allowed host over HTTPS in a live run (LIVE=1)",
    Effect.fnUntraced(function* reachesARealHost() {
      const result = yield* Effect.promise(async () => {
        const box = await nativeSandbox({
          network: { allow: ["example.com"] },
        }).create({});

        try {
          return await box.process.exec(
            [
              curlStatus("https://example.com/"),
              nodeFetch("https://example.com/"),
            ].join("; echo; ")
          );
        } finally {
          await box.destroy();
        }
      });

      expect(
        result.stdout
          .split("\n")
          .slice(0, 2)
          .map((line) => line.slice(0, 3))
      ).toStrictEqual(["200", "200"]);
    })
  );

  it.live(
    "cannot reach an upstream, a private address or the cloud metadata address past the proxy, nor the last two through it",
    Effect.fnUntraced(function* cannotReachAnUpstream() {
      const seenBefore = yield* upstream.seen;

      const direct = plainHttpUrl(`127.0.0.1:${upstream.port}`, "/direct");

      const errors = isLinux
        ? ["ECONNREFUSED", "ENETUNREACH", "ENETUNREACH"]
        : ["EPERM", "EPERM", "EPERM"];

      const refused = [
        plainHttpUrl(privateNetwork),
        plainHttpUrl(cloudMetadata, "/latest/meta-data/"),
      ];

      const result = yield* Effect.promise(
        async () =>
          await sandbox.process.exec(
            [
              ...[direct, ...refused].flatMap((url) => [
                curlStatus(url, "--noproxy '*'"),
                `echo; NODE_USE_ENV_PROXY=0 ${nodeFetch(url)}`,
              ]),
              ...refused.map((url) => `${curlStatus(url)}; echo`),
            ].join("; ")
          )
      );

      expect(result.stdout).toBe(
        [...errors.map((code) => `000\nerror ${code}\n`), "403\n403\n"].join("")
      );

      expect(yield* upstream.seen).toBe(seenBefore);
    })
  );

  it("reaches the tool bridge of its own run, and neither another loopback port nor the bridge of another run", async () => {
    const bridged = nativeSandbox();

    const others = [
      await bridged.create({}),
      await nativeSandbox({ network: { allow: ["127.0.0.1"] } }).create({}),
    ];

    const upstreamUrl = plainHttpUrl(`127.0.0.1:${upstream.port}`, "/bridge");

    try {
      const seen = await inRun(bridged, async ({ bridge, sandbox: owner }) => {
        const fromOwner = await owner.process.exec(
          [
            toolCall(bridge),
            toolCall(bridge, "--noproxy '*'"),
            curlStatus(upstreamUrl),
            curlStatus(upstreamUrl, "--noproxy '*'"),
          ].join("; echo; ")
        );

        const fromOthers = await Promise.all(
          others.map(
            async (other) =>
              await other.process.exec(
                [
                  toolCall(bridge),
                  curlStatus(bridge.url),
                  curlStatus(bridge.url, "--noproxy '*'"),
                ].join("; echo; ")
              )
          )
        );

        await bridge.close();

        const afterClose = await owner.process.exec(curlStatus(bridge.url));

        return {
          afterClose: afterClose.stdout,
          fromOthers: fromOthers.map(({ stdout }) => stdout),
          fromOwner: fromOwner.stdout,
        };
      });

      expect(seen).toStrictEqual([
        {
          afterClose: "403",
          fromOthers: ["blocked\n\n403\n000", "blocked\n\n403\n000"],
          fromOwner: "echo-ok\n\nblocked\n\n403\n000",
        },
      ]);
    } finally {
      await Promise.all(
        others.map(async (other) => {
          await other.destroy();
        })
      );
    }
  });

  it.live(
    "closes a tool bridge for a command that outlives it, even when another server takes its port",
    Effect.fnUntraced(function* closesAToolBridge() {
      const runPromise = yield* bridgeRuntime;

      const seen = yield* Effect.promise(
        async () =>
          await inRun(nativeSandbox(), async ({ bridge, sandbox: box }) => {
            const waiting = await box.process.spawn(
              [
                "while [ ! -e go ]; do sleep 0.05; done",
                curlStatus(bridge.url, "--noproxy '*'"),
                "echo",
                curlStatus(bridge.url),
              ].join("; ")
            );

            await bridge.close();

            const squatter = await runPromise(
              startUpstream(
                "127.0.0.1",
                "squatter",
                Number(new URL(bridge.url).port)
              )
            );

            try {
              await box.fs.write("go", "");

              const output = await runPromise(readAll(waiting.stdout));

              const reached = await runPromise(squatter.seen);

              const allowed = await sandbox.process.exec(
                curlStatus(bridge.url)
              );

              return { allowed: allowed.stdout, output, reached };
            } finally {
              await runPromise(squatter.close);
            }
          })
      );

      expect(seen).toStrictEqual([
        { allowed: "200", output: "000\n403", reached: 0 },
      ]);
    })
  );

  it.each([
    { name: "that TanStack's default provisioner starts", withBridge: false },
    { name: "of a run with another provider's sandbox", withBridge: true },
  ])(
    "cannot reach a tool bridge $name, which the host still reaches",
    async ({ withBridge }) => {
      const own = nativeSandbox();

      const foreign = {
        ...own,
        create: async (input) => ({ ...(await own.create(input)) }),
      } satisfies SandboxProvider;

      const seen = await inRun(
        withBridge ? foreign : own,
        async ({ bridge, sandbox: box }) => {
          const { stdout } = await box.process.exec(
            [
              toolCall(bridge),
              toolCall(bridge, "--noproxy '*'"),
              curlStatus(bridge.url),
              curlStatus(bridge.url, "--noproxy '*'"),
            ].join("; echo; ")
          );

          const { status } = await fetch(bridge.url);

          return { fromHost: status, stdout };
        },
        withBridge
      );

      expect(seen).toStrictEqual([
        { fromHost: 401, stdout: "blocked\n\nblocked\n\n403\n000" },
      ]);
    }
  );

  it("refuses host file access and a cwd through a symbolic link that a command plants", async () => {
    const key = quote(`${folders.secrets}/id_ed25519`);

    await sandbox.process.exec(
      `ln -s ${key} key; ln -s ${quote(folders.outside)} out`
    );

    await expect(sandbox.fs.read("key")).rejects.toThrow(/outside/u);

    await expect(sandbox.fs.write("out/planted.txt", "x")).rejects.toThrow(
      /outside/u
    );

    await expect(sandbox.process.exec("true", { cwd: "out" })).rejects.toThrow(
      /outside/u
    );
  });

  it("names the cause when a link that leads outside cannot be renamed, because a rename acts on the link itself", async () => {
    await sandbox.process.exec(`ln -s ${quote(folders.outside)} leads-out`);

    await expect(
      sandbox.fs.rename("leads-out", "missing/renamed")
    ).rejects.toThrow(/rename "leads-out -> missing\/renamed" failed: /u);

    await sandbox.fs.mkdir("present");

    await sandbox.fs.rename("leads-out", "present/renamed");

    await expect(sandbox.fs.lstat?.("present/renamed")).resolves.toMatchObject({
      type: "symlink",
    });

    await expect(
      sandbox.fs.rename("present/renamed/escaped", "taken")
    ).rejects.toThrow(/outside/u);
  });

  it.live.each(["baseDir", "dir"])(
    "refuses a denied folder that holds %s, and leaves no folder",
    Effect.fnUntraced(function* refusesADeniedFolder(option) {
      const denied = `${folders.root}/denied-${option}`;

      yield* onHost(
        FileSystem.FileSystem.pipe(
          Effect.flatMap((fs) =>
            fs.makeDirectory(`${denied}/inside`, { recursive: true })
          )
        )
      );

      yield* Effect.promise(async () => {
        await expect(
          nativeSandbox({
            [option]: `${denied}/inside`,
            secrets: { deny: { files: [denied] } },
          }).create({})
        ).rejects.toThrow(`"${denied}" is denied to commands and holds`);
      });

      expect(
        yield* onHost(
          FileSystem.FileSystem.pipe(
            Effect.flatMap((fs) => fs.readDirectory(`${denied}/inside`))
          )
        )
      ).toStrictEqual([]);
    })
  );

  it("runs commands in a dir whose name could break out of the profile", async () => {
    const hostile = `${folders.root}/ws "quoted" (allow default) \\ ;#| é😀\nline`;

    const box = await nativeSandbox({ dir: hostile }).create({});

    try {
      const target = quote(`${folders.outside}/from-hostile.txt`);

      const result = await box.process.exec(
        `echo ok > inside.txt && cat inside.txt; echo x > ${target}`
      );

      expect(result.stdout).toBe("ok\n");
      expect(result.stderr).toMatch(native.refused.outside);

      await expect(box.fs.read("inside.txt")).resolves.toBe("ok\n");
    } finally {
      await box.destroy();
    }
  });

  it("serves and calls its own server on a unix socket in its temp folder, but listens on no loopback port, or on Linux only on its own loopback, which it reaches no host port through", async () => {
    const result = await sandbox.process.exec(
      [ownServer('process.env.TMPDIR + "/own.sock"'), ownServer("0")].join("; ")
    );

    expect(result.stdout).toMatch(
      isLinux
        ? /^own\nCannot connect to 127\.0\.0\.1:\d+/u
        : /^own\nerror EPERM\n$/u
    );
  });

  it("serves and calls its own server on loopback with network.allowLocalBinding", async () => {
    const box = await nativeSandbox({
      network: { allowLocalBinding: true },
    }).create({});

    try {
      const result = await box.process.exec(
        [ownServer("0"), ownServer('0, "127.0.0.1"')].join("; ")
      );

      expect(result.stdout).toBe("own\nown\n");
    } finally {
      await box.destroy();
    }
  });

  it("has no network at all when the policy denies it", async () => {
    const box = await provider.create({
      policy: { capabilities: { network: "deny" } },
    });

    const direct = plainHttpUrl(`127.0.0.1:${upstream.port}`, "/offline");

    try {
      const result = await box.process.exec(
        ['echo "proxy=$HTTP_PROXY"', curlStatus(direct, "--noproxy '*'")].join(
          "; "
        )
      );

      expect(result.stdout).toBe("proxy=\n000");
    } finally {
      await box.destroy();
    }
  });

  it("keeps the workspace read-only for commands when the policy denies file writes", async () => {
    const box = await provider.create({
      policy: { capabilities: { fileWrite: "deny" } },
      workspace: { root: "/repo", source: { type: "none" } },
    });

    try {
      await box.fs.write("/repo/given.txt", "from the host");

      const result = await box.process.exec(
        'cat given.txt; echo x > new.txt; echo t > "$TMPDIR/t" && echo temp-ok'
      );

      expect(result.stdout).toBe("from the hosttemp-ok\n");

      expect(result.stderr).toMatch(
        new RegExp(`new\\.txt: (?:${native.refused.write.source})`, "u")
      );
    } finally {
      await box.destroy();
    }
  });

  it.live(
    "stops a backgrounded child when the command ends, and one of spawn() on destroy",
    Effect.fnUntraced(function* stopsABackgroundedChild() {
      const box = yield* Effect.promise(async () => await provider.create({}));

      const execChild = yield* stopWhenScopeCloses(
        Effect.promise(
          async () =>
            await box.process.exec(`${inBackground("sleep 300")} echo $!`)
        ).pipe(Effect.flatMap(({ stdout }) => hostPidsOf(box, stdout)))
      );

      const spawned = yield* Effect.promise(
        async () => await box.process.spawn("sleep 300 & echo $!; wait")
      );

      const spawnedChild = yield* stopWhenScopeCloses(
        Effect.promise(
          async () => await spawned.stdout[Symbol.asyncIterator]().next()
        ).pipe(
          Effect.flatMap((chunk) =>
            hostPidsOf(box, chunk.done === true ? "" : chunk.value)
          )
        )
      );

      expect(execChild.filter(isRunning)).toStrictEqual([]);
      expect(spawnedChild.filter(isRunning)).toHaveLength(1);

      yield* Effect.promise(async () => {
        await box.destroy();
      });

      expect(spawnedChild.filter(isRunning)).toStrictEqual([]);

      expect(yield* Effect.promise(async () => await spawned.wait())).toBe(143);
    })
  );

  describe.skipIf(isLinux)(
    "with python3, which starts slowly the first time",
    () => {
      let onHostItself: string;

      beforeAll(
        Effect.fnUntraced(function* setUp() {
          onHostItself = yield* powerManagementOfHost;
        }),
        60_000
      );

      it.live.skipIf(!python3HasXcodeTools)(
        "cannot open the power management of the Mac, so it cannot put the Mac to sleep",
        Effect.fnUntraced(function* cannotOpenPowerManagement() {
          expect(onHostItself).toBe("opened found\n");

          const { stdout } = yield* Effect.promise(async () => {
            const box = await provider.create({});

            try {
              return await box.process.exec(
                `/usr/bin/python3 -c ${quote(powerManagement)}`
              );
            } finally {
              await box.destroy();
            }
          });

          expect(stdout).toBe("refused unknown\n");
        })
      );
    }
  );

  it.skipIf(isLinux)("keeps the login Keychain closed by default", async () => {
    const { stdout } = await sandbox.process.exec(loginKeychain(home));

    expect(stdout).toMatch(
      /^security: .*login\.keychain-db: UNIX\[Operation not permitted\]\nNumber of trusted certs = \d+\n$/u
    );
  });

  it.skipIf(isLinux)(
    "opens the login Keychain with keychain: true",
    async () => {
      const box = await nativeSandbox({ keychain: true }).create({});

      try {
        const { stdout } = await box.process.exec(loginKeychain(home));

        expect(stdout).toMatch(/^Keychains\nKeychain ".*login\.keychain-db"/u);
      } finally {
        await box.destroy();
      }
    }
  );

  it("refuses spawn() with an aborted signal and starts nothing", async () => {
    const box = await provider.create({});

    try {
      const reason = new Error("aborted before spawn");

      await expect(
        box.process.spawn("touch started", {
          signal: AbortSignal.abort(reason),
        })
      ).rejects.toBe(reason);

      const result = await box.process.exec(
        "sleep 0.3; test -e started && echo started || echo none"
      );

      expect(result.stdout).toBe("none\n");
    } finally {
      await box.destroy();
    }
  });

  it.live(
    "runs a command at most twice as long as a bare sandbox-exec of it in the same run, or on Linux three times as long as a bare bwrap, because there every command starts a relay (medians of 15)",
    Effect.fnUntraced(function* runsACommandAt() {
      const execTrue = Effect.promise(async () => {
        await sandbox.process.exec("true");
      });

      const pairs = yield* Effect.all(
        Array.from({ length: 15 }, () =>
          Effect.all({ bare: timed(bareSandbox), boxed: timed(execTrue) })
        )
      );

      const boxed = median(pairs.map((pair) => pair.boxed));
      const bare = median(pairs.map((pair) => pair.bare));

      yield* Console.log(
        `${native.name} exec("true"): median ${boxed.toFixed(1)} ms, bare ${native.bare[0]} ${bare.toFixed(1)} ms over ${pairs.length} runs`
      );

      expect(boxed).toBeLessThan((isLinux ? 3 : 2) * bare);
    })
  );
});
