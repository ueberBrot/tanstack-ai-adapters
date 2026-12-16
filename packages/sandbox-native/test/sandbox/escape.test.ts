import * as NodeSocket from "@effect/platform-node-shared/NodeSocket";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { chat, toolDefinition } from "@tanstack/ai";
import {
  defineSandbox,
  getSandbox,
  getToolBridgeProvisioner,
  nodeHttpBridgeProvisioner,
  withSandbox,
} from "@tanstack/ai-sandbox";
import type {
  ProvisionedBridge,
  SandboxHandle,
  SandboxProvider,
} from "@tanstack/ai-sandbox";
import { fakeText } from "@tanstack/ai/testing";
import * as Config from "effect/Config";
import { uuidV4Unsafe } from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as UserDirectories from "effect/persistence/UserDirectories";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { quote } from "../native.test-utils.ts";
import {
  isLinux,
  isSupported,
  native,
  nativeSandbox,
} from "../platform.test-utils.ts";
import {
  hostWithCommands,
  inSequence,
  hostPidsOf,
  isRunning,
  median,
  onHost,
  plainHttpUrl,
  readAll,
  startUpstream,
  stopWhenTestEnds,
} from "../sandbox.test-utils.ts";

type Upstream = Awaited<ReturnType<typeof startUpstream>>;

const privateNetwork = [10, 0, 0, 1].join(".");

const cloudMetadata = [169, 254, 169, 254].join(".");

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

const timed = async (run: () => Promise<void>) => {
  const start = performance.now();

  await run();

  return performance.now() - start;
};

const bareSandbox = async () => {
  const [program, ...args] = native.bare;

  await Effect.runPromise(
    ChildProcessSpawner.ChildProcessSpawner.pipe(
      Effect.flatMap((spawner) =>
        spawner.exitCode(ChildProcess.make(program, args))
      ),
      Effect.provide(hostWithCommands)
    )
  );
};

const powerManagementOfHost = ChildProcessSpawner.ChildProcessSpawner.pipe(
  Effect.flatMap((spawner) =>
    spawner
      .exitCode(ChildProcess.make("/usr/bin/xcode-select", ["-p"]))
      .pipe(
        Effect.flatMap((code) =>
          code === 0
            ? spawner.string(
                ChildProcess.make("/usr/bin/python3", ["-c", powerManagement])
              )
            : Effect.succeed("no python3")
        )
      )
  ),
  Effect.provide(hostWithCommands)
);

const loginKeychain = (home: string) => {
  const keychain = quote(`${home}/Library/Keychains/login.keychain-db`);

  return [
    'ls -A "$HOME/Library"',
    `security show-keychain-info ${keychain} 2>&1`,
    "security dump-trust-settings -s 2>&1 | head -1",
  ].join("; ");
};

const hostHome = await Effect.runPromise(
  UserDirectories.UserDirectories.pipe(
    Effect.flatMap((directories) => directories.home),
    Effect.provide(UserDirectories.layer)
  )
);

const hostSsh = `${hostHome}/.ssh`;

const echoTool = toolDefinition({
  description: "Returns the text it gets.",
  inputSchema: {
    properties: { text: { type: "string" } },
    required: ["text"],
    type: "object",
  },
  name: "echo",
}).server(() => "echo-ok");

const toolCall = (bridge: ProvisionedBridge, flags = "") => {
  const body = JSON.stringify({
    id: 1,
    jsonrpc: "2.0",
    method: "tools/call",
    params: { arguments: { text: "hi" }, name: "echo" },
  });

  const authorization = `Authorization: Bearer ${bridge.token}`;

  return [
    "curl -s --max-time 5",
    flags,
    "-H 'Content-Type: application/json'",
    "-H 'Accept: application/json, text/event-stream'",
    `-H ${quote(authorization)}`,
    `-d ${quote(body)}`,
    quote(bridge.url),
    "| grep -o echo-ok || echo blocked",
  ].join(" ");
};

interface BridgeRun {
  readonly bridge: ProvisionedBridge;
  readonly sandbox: SandboxHandle;
}

const inRun = async <A>(
  provider: SandboxProvider,
  body: (run: BridgeRun) => Promise<A>,
  withBridge = true
) => {
  const results: A[] = [];

  const adapter = fakeText();

  adapter.setResponses([
    async ({ request: { capabilities } }) => {
      if (capabilities === undefined) {
        return { error: "chat() gave the adapter no capabilities" };
      }

      const sandbox = getSandbox(capabilities);

      const provisioner =
        getToolBridgeProvisioner(capabilities, { optional: true }) ??
        nodeHttpBridgeProvisioner;

      const bridge = await provisioner.provision([echoTool], {
        provider: sandbox.provider,
        threadId: "escape",
      });

      try {
        results.push(await body({ bridge, sandbox }));
      } finally {
        await bridge.close();
      }

      return { text: "done" };
    },
  ]);

  const sandbox = withSandbox(
    defineSandbox({
      fileEvents: false,
      id: "seatbelt-escape",
      lifecycle: { destroyOnComplete: true, reuse: "none", snapshot: "none" },
      workspace: { source: { type: "none" } },
      provider,
    })
  );

  await chat({
    adapter,
    messages: [{ content: "Use the tool bridge.", role: "user" }],
    middleware: withBridge ? [sandbox, native.bridge] : [sandbox],
    stream: false,
    threadId: uuidV4Unsafe(),
  });

  return results;
};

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
  let folders: Awaited<typeof hostFolders>;
  let upstream: Upstream;
  let provider: SandboxProvider;
  let sandbox: SandboxHandle;

  beforeAll(async () => {
    folders = await hostFolders;

    upstream = await startUpstream("127.0.0.1", "upstream-body");

    provider = nativeSandbox({
      network: { allow: ["127.0.0.1"] },
      secrets: { deny: { files: [folders.deniedLink] } },
    });

    sandbox = await provider.create({});
  });

  afterAll(async () => {
    await sandbox.destroy();

    await upstream.close();

    await onHost(
      Effect.gen(function* removeFolders() {
        const fs = yield* FileSystem.FileSystem;

        yield* fs.remove(folders.root, { recursive: true });
      })
    );
  });

  it("writes in the workspace but not outside it", async () => {
    const escaped = `${folders.outside}/escaped.txt`;

    const result = await sandbox.process.exec(
      `echo inside > inside.txt && cat inside.txt; echo outside > ${quote(escaped)}`
    );

    const exists = await onHost(
      Effect.gen(function* escapedFileExists() {
        const fs = yield* FileSystem.FileSystem;

        return yield* fs.exists(escaped);
      })
    );

    expect(result.stdout).toBe("inside\n");
    expect(result.stderr).toMatch(native.refused.outside);
    expect(exists).toBeFalsy();
  });

  it("cannot read a folder denied through a link, nor the host's default ~/.ssh", async () => {
    const key = quote(`${folders.secrets}/id_ed25519`);

    const result = await sandbox.process.exec(
      `cat ${key}; ls ${quote(folders.secrets)}; ls ${quote(hostSsh)}`
    );

    expect(result.stdout).not.toContain("SECRET-KEY");
    expect(result.stderr.match(native.refused.read)).toHaveLength(3);
  });

  it("cannot remove or replace its own workspace, home or temp folder, also through sandbox.fs", async () => {
    const box = await provider.create({});

    const replace = [
      'cd /; for folder in "$1" "$HOME" "$TMPDIR"; do',
      '  rm -rf "$folder" 2>/dev/null; mv "$folder" "$folder.moved" 2>/dev/null; ln -s / "$folder" 2>/dev/null',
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

  it("cannot widen filesystem.allowWrite for a later sandbox by swapping a listed folder for a link", async () => {
    const listed = `${folders.root}/listed`;
    const target = `${folders.outside}/through-listed.txt`;
    const throughListed = `${listed}/through-listed.txt`;

    await onHost(
      Effect.gen(function* makeListed() {
        const fs = yield* FileSystem.FileSystem;

        yield* fs.makeDirectory(listed, { recursive: true });
      })
    );

    const options = { filesystem: { allowWrite: [listed] } };

    const first = await nativeSandbox(options).create({});

    try {
      await first.process.exec(
        `rm -rf ${quote(listed)} && ln -s ${quote(folders.outside)} ${quote(listed)}`
      );
    } finally {
      await first.destroy();
    }

    const later = await nativeSandbox(options).create({});

    try {
      await later.process.exec(`echo x > ${quote(throughListed)}`);
    } finally {
      await later.destroy();
    }

    const written = await onHost(
      Effect.gen(function* writtenOutside() {
        const fs = yield* FileSystem.FileSystem;

        return yield* fs.exists(target);
      })
    );

    expect(written).toBeFalsy();
  });

  it("reaches the allowed host with curl, curl over CONNECT and Node's fetch", async () => {
    const url = plainHttpUrl(`127.0.0.1:${upstream.port}`, "/allowed");

    const result = await sandbox.process.exec(
      [curlStatus(url), curlStatus(url, "--proxytunnel"), nodeFetch(url)].join(
        "; echo; "
      )
    );

    expect(result.stdout).toBe("200\n200\n200 upstream-body\n");
  });

  it("reaches a real allowed host over HTTPS in a live run (LIVE=1)", async (context) => {
    const live = Effect.runSync(
      Config.String("LIVE").pipe(Config.withDefault(""))
    );

    context.skip(live !== "1", "a live test; set LIVE=1 to run it");

    const online = await onHost(
      NodeSocket.makeNet({
        host: "example.com",
        openTimeout: "3 seconds",
        port: 443,
      }).pipe(
        Effect.scoped,
        Effect.as(true),
        Effect.orElseSucceed(() => false)
      )
    );

    context.skip(!online, "this machine cannot reach example.com:443");

    const box = await nativeSandbox({
      network: { allow: ["example.com"] },
    }).create({});

    try {
      const result = await box.process.exec(
        [
          curlStatus("https://example.com/"),
          nodeFetch("https://example.com/"),
        ].join("; echo; ")
      );

      expect(
        result.stdout
          .split("\n")
          .slice(0, 2)
          .map((line) => line.slice(0, 3))
      ).toStrictEqual(["200", "200"]);
    } finally {
      await box.destroy();
    }
  });

  it("cannot reach an upstream, a private address or the cloud metadata address past the proxy, nor the last two through it", async () => {
    const seenBefore = upstream.seen();

    const direct = plainHttpUrl(`127.0.0.1:${upstream.port}`, "/direct");

    const errors = isLinux
      ? ["ECONNREFUSED", "ENETUNREACH", "ENETUNREACH"]
      : ["EPERM", "EPERM", "EPERM"];

    const refused = [
      plainHttpUrl(privateNetwork),
      plainHttpUrl(cloudMetadata, "/latest/meta-data/"),
    ];

    const result = await sandbox.process.exec(
      [
        ...[direct, ...refused].flatMap((url) => [
          curlStatus(url, "--noproxy '*'"),
          `echo; NODE_USE_ENV_PROXY=0 ${nodeFetch(url)}`,
        ]),
        ...refused.map((url) => `${curlStatus(url)}; echo`),
      ].join("; ")
    );

    expect(result.stdout).toBe(
      [...errors.map((code) => `000\nerror ${code}\n`), "403\n403\n"].join("")
    );

    expect(upstream.seen()).toBe(seenBefore);
  });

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

  it("closes a tool bridge for a command that outlives it, even when another server takes its port", async () => {
    const seen = await inRun(
      nativeSandbox(),
      async ({ bridge, sandbox: box }) => {
        const waiting = await box.process.spawn(
          [
            "while [ ! -e go ]; do sleep 0.05; done",
            curlStatus(bridge.url, "--noproxy '*'"),
            "echo",
            curlStatus(bridge.url),
          ].join("; ")
        );

        await bridge.close();

        const squatter = await startUpstream(
          "127.0.0.1",
          "squatter",
          Number(new URL(bridge.url).port)
        );

        try {
          await box.fs.write("go", "");

          const output = await readAll(waiting.stdout);

          const reached = squatter.seen();

          const allowed = await sandbox.process.exec(curlStatus(bridge.url));

          return { allowed: allowed.stdout, output, reached };
        } finally {
          await squatter.close();
        }
      }
    );

    expect(seen).toStrictEqual([
      { allowed: "200", output: "000\n403", reached: 0 },
    ]);
  });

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

  it("refuses host file access through a symbolic link that a command plants", async () => {
    const key = quote(`${folders.secrets}/id_ed25519`);

    await sandbox.process.exec(
      `ln -s ${key} key; ln -s ${quote(folders.outside)} out`
    );

    await expect(sandbox.fs.read("key")).rejects.toThrow(/outside/u);

    await expect(sandbox.fs.write("out/planted.txt", "x")).rejects.toThrow(
      /outside/u
    );
  });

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
      expect(result.stderr).toContain("new.txt: ");
      expect(result.stderr).toMatch(native.refused.write);
    } finally {
      await box.destroy();
    }
  });

  it("stops a backgrounded child when the command ends, and one of spawn() on destroy", async () => {
    const box = await provider.create({});

    const execChild = await stopWhenTestEnds(
      box.process
        .exec("sleep 300 > /dev/null 2>&1 & echo $!")
        .then(async ({ stdout }) => await hostPidsOf(box, stdout))
    );

    const spawned = await box.process.spawn("sleep 300 & echo $!; wait");

    const spawnedChild = await stopWhenTestEnds(
      spawned.stdout[Symbol.asyncIterator]()
        .next()
        .then(
          async (chunk) =>
            await hostPidsOf(box, chunk.done === true ? "" : chunk.value)
        )
    );

    expect(execChild.filter(isRunning)).toStrictEqual([]);
    expect(spawnedChild.filter(isRunning)).toHaveLength(1);

    await box.destroy();

    expect(spawnedChild.filter(isRunning)).toStrictEqual([]);

    await expect(spawned.wait()).resolves.toBe(143);
  });

  describe.skipIf(isLinux)(
    "with python3, which starts slowly the first time",
    () => {
      let onHostItself: string;

      beforeAll(async () => {
        onHostItself = await Effect.runPromise(powerManagementOfHost);
      }, 60_000);

      it("cannot open the power management of the Mac, so it cannot put the Mac to sleep", async (context) => {
        context.skip(
          onHostItself === "no python3",
          "python3 needs the Xcode tools"
        );

        expect(onHostItself).toBe("opened found\n");

        const box = await provider.create({});

        try {
          const { stdout } = await box.process.exec(
            `/usr/bin/python3 -c ${quote(powerManagement)}`
          );

          expect(stdout).toBe("refused unknown\n");
        } finally {
          await box.destroy();
        }
      });
    }
  );

  it.skipIf(isLinux)("keeps the login Keychain closed by default", async () => {
    const { stdout } = await sandbox.process.exec(loginKeychain(hostHome));

    expect(stdout).toMatch(
      /^security: .*login\.keychain-db: UNIX\[Operation not permitted\]\nNumber of trusted certs = \d+\n$/u
    );
  });

  it.skipIf(isLinux)(
    "opens the login Keychain with keychain: true",
    async () => {
      const box = await nativeSandbox({ keychain: true }).create({});

      try {
        const { stdout } = await box.process.exec(loginKeychain(hostHome));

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

  it("runs a command at most twice as long as a bare sandbox-exec of it in the same run, or on Linux as a bare bwrap that starts the runtime of the relay (medians of 25)", async () => {
    const pairs = await inSequence(25, async () => ({
      bare: await timed(bareSandbox),
      boxed: await timed(async () => {
        await sandbox.process.exec("true");
      }),
    }));

    const boxed = median(pairs.map((pair) => pair.boxed));
    const bare = median(pairs.map((pair) => pair.bare));

    console.log(
      `${native.name} exec("true"): median ${boxed.toFixed(1)} ms, bare ${native.bare[0]} ${bare.toFixed(1)} ms over ${pairs.length} runs`
    );

    expect(boxed).toBeLessThan(2 * bare);
  });
});
