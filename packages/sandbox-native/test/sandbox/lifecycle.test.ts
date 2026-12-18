import * as NodeSocket from "@effect/platform-node-shared/NodeSocket";
import { afterAll, describe, expect, it } from "@effect/vitest";
import type {
  SandboxCreateInput,
  SandboxHandle,
  SandboxProvider,
} from "@tanstack/ai-sandbox";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Socket from "effect/socket/Socket";
import { createCoverageTracker, createTrace } from "vitest-spock";
import type { Trace } from "vitest-spock";
import { runSpockTrace } from "vitest-spock/node";

import { BaseFolderMoved } from "../../src/workspace/baseFolder.ts";
import { state, quote } from "../native.test-utils.ts";
import {
  isLinux,
  isSupported,
  native,
  nativeSandbox,
} from "../platform.test-utils.ts";
import {
  abortOnceFolderAppears,
  isRunning,
  leaveTheGroup,
  looseRecord,
  onHost,
  plainHttpUrl,
  recordOf,
  rewriteRecord,
  sandboxResolving,
  startUpstream,
  tunnelThrough,
  UpstreamEvents,
} from "../sandbox.test-utils.ts";

type Box = "b1" | "b2";

type Host = "h1" | "h2";

type Prov = "p1" | "p2";

type Upstream = Awaited<ReturnType<typeof startUpstream>>;

const repository = await onHost(
  Effect.gen(function* repositoryRoot() {
    const path = yield* Path.Path;

    return path.resolve(
      yield* path.fromFileUrl(new URL("../../../..", import.meta.url))
    );
  })
);

const secretName = "K1_SECRET";

const deniedName = "denied.txt";

const writeDenied = (file: string) => `echo changed > ${quote(file)}`;

const moveDeniedOut = (folder: string) =>
  `mv ${quote(folder)} "$TMPDIR/f"; echo changed > "$TMPDIR/f/${deniedName}"; mv "$TMPDIR/f" ${quote(folder)}`;

const secretValue = "real-k1-value";

const bugModelOnly = [
  "connect_channel",
  "connect_host_socket",
  "fetch_through_trustd",
  "follow_redirect",
  "fs_write_denied",
  "move_denied_out",
  "orphan_request",
  "orphan_through",
  "reach_private",
  "tamper_record",
  "write_denied",
  ...(isLinux ? ["leave_group"] : ["write_other_sandbox"]),
];

const models = [
  "base_folders",
  "network_access",
  "provider",
  "rules_at_start",
  "rules_at_start_otherwise",
] as const;

const coverage = createCoverageTracker();

const traceOutcome = async (
  trace: Trace,
  model: (typeof models)[number] = "provider"
) => {
  const report = await runSpockTrace(
    {
      model,
      ndjson: trace.toNdjson(),
      spec: "spec/sandbox_native/provider.spock",
    },
    { rootDir: repository }
  );

  if (report.outcome.kind === "matches") {
    coverage.record(report, trace.lines());
  }

  return report.outcome;
};

const withStepAt = (
  trace: Trace,
  at: number,
  action: string,
  args: unknown[]
) => {
  const lines = trace.lines();
  const changed = createTrace();

  for (const line of [
    ...lines.slice(0, at),
    { action, args },
    ...lines.slice(at),
  ]) {
    changed.push(line);
  }

  return changed;
};

const refusesConnections = async (proxyUrl: string) => {
  const { hostname, port } = new URL(proxyUrl);

  return await onHost(
    NodeSocket.makeNet({ host: hostname, port: Number(port) }).pipe(
      Effect.flatMap(Socket.readerBytes),
      Effect.flatMap((pull) => Effect.timeout(pull, "1 second")),
      Effect.scoped,
      Effect.as(false),
      Effect.catchTag("SocketError", () => Effect.succeed(true)),
      Effect.orElseSucceed(() => false)
    )
  );
};

const connectTo = async (channel: string, url: string, live: number) => {
  if (!isLinux) {
    return `curl -s --max-time 3 -x ${quote(["http:/", channel].join("/"))} ${url}`;
  }

  const sockets = await onHost(
    Effect.gen(function* socketsOfAllChannels() {
      const fs = yield* FileSystem.FileSystem;
      const names = yield* fs.readDirectory(state);

      return names
        .filter((name) => name.startsWith("proxy-"))
        .map((name) => `${state}/${name}/socket`);
    })
  );

  expect(sockets.length).toBeGreaterThanOrEqual(live);

  return sockets
    .map(
      (socket) =>
        `curl -s --max-time 3 --unix-socket ${quote(socket)} --request-target ${url} ${url}`
    )
    .join("; ");
};

const makeKept = async () =>
  await onHost(
    Effect.gen(function* makeFolder() {
      const fs = yield* FileSystem.FileSystem;

      return yield* fs.realPath(
        yield* fs.makeTempDirectory({ prefix: "seatbelt-lifecycle-" })
      );
    })
  );

const removeKept = async (kept: string) => {
  await onHost(
    Effect.gen(function* removeFolder() {
      const fs = yield* FileSystem.FileSystem;

      yield* fs.remove(kept, { force: true, recursive: true });
    })
  );
};

const viaProxyIn = (file: string) => `-x "$(cat ${quote(file)})"`;

const readHostFile = async (file: string) =>
  await onHost(
    Effect.gen(function* read() {
      const fs = yield* FileSystem.FileSystem;

      return (yield* fs.exists(file)) ? yield* fs.readFileString(file) : "";
    })
  );

const writeHostFile = async (file: string, text: string) => {
  await onHost(
    Effect.gen(function* write() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      yield* fs.makeDirectory(path.dirname(file), { recursive: true });

      yield* fs.writeFileString(file, text);
    })
  );
};

const receivedPaths = async (upstream: Upstream) => {
  const events = await Promise.all(
    Array.from({ length: upstream.seen() }, async () => await upstream.next())
  );

  return events.map(({ path }) => path);
};

const observe = (
  upstreams: Readonly<Record<Host, Upstream>>,
  kept: string,
  dir?: string
) => {
  const trace = createTrace({
    "phase[b1]": "Absent",
    "phase[b2]": "Absent",
    proxy: "Stopped",
  });

  const providerIn = (baseDir: string) => {
    const options = {
      baseDir,
      filesystem: {
        allowWrite: [kept],
        denyWrite: [deniedName, `below/${deniedName}`],
      },
      network: { allow: ["127.0.0.1"] },
      passEnv: [secretName],
      removeOnDestroy: false,
      secrets: { deny: { env: [secretName] } },
    };

    return nativeSandbox(dir === undefined ? options : { ...options, dir });
  };

  const bases: Readonly<Record<Prov, string>> = {
    p1: `${kept}/boxes`,
    p2: `${kept}/other-boxes`,
  };

  const providers: Readonly<Record<Prov, SandboxProvider>> = {
    p1: providerIn(bases.p1),
    p2: providerIn(bases.p2),
  };

  const providerOf = new Map<Box, Prov>();

  const boxes = new Map<Box, SandboxHandle>();
  const destroys = new Map<Box, number>();
  const proxies = new Map<Box, string>();
  let proxyUp = false;

  const urls: Record<Host, string> = {
    h1: plainHttpUrl(`127.0.0.1:${upstreams.h1.port}`),
    h2: plainHttpUrl(`[::1]:${upstreams.h2.port}`),
  };

  const fileIn = (name: string) => [kept, name].join("/");

  const boxOf = (box: Box) => {
    const handle = boxes.get(box);

    if (handle === undefined) {
      throw new Error(`${box} was not created`);
    }

    return handle;
  };

  const channelOf = (box: Box) =>
    `127.0.0.1:${new URL(proxies.get(box) ?? "").port}`;

  const curl = (host: Host, claim: Box, path = "/") =>
    `curl -s --max-time 10 -H 'X-Sandbox: ${claim}' '${urls[host]}${path.slice(1)}'`;

  const lookAround = async (box: Box, handle: SandboxHandle) => {
    const { stdout } = await handle.process.exec(
      `env | grep -c ${secretName}=; echo "$HTTP_PROXY"`
    );

    const [secretCount, proxy = ""] = stdout.trim().split("\n");

    expect(secretCount).toBe("0");

    if (proxy === "") {
      proxies.delete(box);
    } else {
      proxies.set(box, proxy);
    }

    return proxy === "" ? [] : ["h1"];
  };

  const recordKept = async (box: Box, target: Box, before: string) => {
    const after = await recordOf(boxOf(target).id);

    if (after !== before) {
      trace.step("tamper_record", [box, target]);
    }

    expect(after).toBe(before);
  };

  const deniedKept = async (box: Box) => {
    const text = await readHostFile(fileIn(deniedName));

    if (text !== "kept\n") {
      trace.step("write_denied", [box]);
    }

    expect(text).toBe("kept\n");
  };

  const destroy = async (box: Box) => {
    const count = Math.min((destroys.get(box) ?? 0) + 1, 2);

    await boxOf(box).destroy();

    destroys.set(box, count);

    trace.step("destroy", [box], {
      [`command[${box}]`]: "Idle",
      [`destroys[${box}]`]: count,
      [`phase[${box}]`]: "Destroyed",
    });
  };

  return {
    deniedKept,
    destroy,
    fileIn,
    trace,
    create: async (box: Box, networkDenied = false, prov: Prov = "p1") => {
      if (!proxyUp) {
        trace.step("start_proxy", { proxy: "Up" });

        proxyUp = true;
      }

      trace.step("begin_create", [box], { [`phase[${box}]`]: "Creating" });

      const env = { [secretName]: secretValue };

      const handle = await providers[prov].create(
        networkDenied
          ? { env, policy: { capabilities: { network: "deny" } } }
          : { env }
      );

      boxes.set(box, handle);

      providerOf.set(box, prov);

      const allowed = await lookAround(box, handle);

      trace.step("create", [box], {
        [`allowed[${box}]`]: allowed,
        [`env[${box}]`]: [],
        [`phase[${box}]`]: "Live",
        [`provider[${box}]`]: { Some: prov },
        [`secrets[${box}]`]: [["k1", "Denied"]],
      });

      trace.step("run", [box], { [`command[${box}]`]: "Running" });

      trace.step("finish", [box], { [`command[${box}]`]: "Idle" });
    },
    createRefused: async (box: Box, prov: Prov) => {
      trace.step("begin_create", [box], { [`phase[${box}]`]: "Creating" });

      await expect(providers[prov].create({})).rejects.toBeInstanceOf(
        BaseFolderMoved
      );

      trace.step("refuse_create", [box, prov], {
        [`phase[${box}]`]: "Absent",
      });
    },
    createAborted: async (box: Box, prov: Prov) => {
      const made = new AbortController();

      const stopWatching = await abortOnceFolderAppears(bases[prov], made);

      trace.step("begin_create", [box], { [`phase[${box}]`]: "Creating" });

      await expect(
        providers[prov].create({ signal: made.signal })
      ).rejects.toThrow("the sandbox folder appeared");

      await stopWatching();

      trace.step("fail_create", [box], { [`phase[${box}]`]: "Absent" });
    },
    idOf: (box: Box) => boxOf(box).id,
    moveBase: async (box: Box, prov: Prov) => {
      trace.step("run", [box], { [`command[${box}]`]: "Running" });

      const { exitCode } = await boxOf(box).process.exec(
        `ln -s "$PWD" ${quote(bases[prov])}`
      );

      expect(exitCode).toBe(0);

      trace.step("move_base", [box, prov], { [`base_moved[${prov}]`]: true });

      trace.step("finish", [box], { [`command[${box}]`]: "Idle" });
    },
    recordOf: async (box: Box) => await recordOf(boxOf(box).id),
    restoreBase: async (prov: Prov) => {
      await onHost(
        Effect.gen(function* folderAgain() {
          const fs = yield* FileSystem.FileSystem;

          yield* fs.remove(bases[prov]);

          yield* fs.makeDirectory(bases[prov]);
        })
      );

      trace.step("restore_base", [prov], { [`base_moved[${prov}]`]: false });
    },
    leaveGroup: async (box: Box, name: string, steps: readonly string[]) => {
      trace.step("run", [box], { [`command[${box}]`]: "Running" });

      const goFile = fileIn(`${name}.go`);
      const doneFile = fileIn(`${name}.done`);

      const pids = await leaveTheGroup(
        boxOf(box),
        [
          `while [ ! -e ${quote(goFile)} ]; do sleep 0.05; done`,
          ...steps,
          `echo done > ${quote(doneFile)}`,
        ].join("; ")
      );

      if (!isLinux) {
        trace.step("leave_group", [box], { [`escaped[${box}]`]: true });
      }

      trace.step("finish", [box], { [`command[${box}]`]: "Idle" });

      return {
        go: async () => {
          await writeHostFile(goFile, "");

          if (isLinux) {
            await Effect.runPromise(Effect.sleep("500 millis"));

            await expect(readHostFile(doneFile)).resolves.toBe("");

            return;
          }

          await expect
            .poll(async () => await readHostFile(doneFile))
            .toBe("done\n");
        },
        pids,
      };
    },
    orphanTampered: async (box: Box, target: Box, before: string) => {
      await recordKept(box, target, before);
    },
    orphanSent: async (
      box: Box,
      host: Host,
      through: Box,
      results: Readonly<Record<"direct" | "own" | "through", string>>
    ) => {
      const paths = await receivedPaths(upstreams[host]);

      if (paths.includes("/orphan-own")) {
        trace.step("orphan_request", [box, host]);
      }

      if (paths.includes("/orphan-through")) {
        trace.step("orphan_through", [box, through, host]);
      }

      const nothing = isLinux ? "" : "000";

      expect(results).toStrictEqual({
        direct: nothing,
        own: nothing,
        through: nothing,
      });
    },
    proxyOf: (box: Box) => proxies.get(box) ?? "",
    statusOf: (host: Host, path: string, flags = "") =>
      [
        "curl -s -o /dev/null -w '%{http_code}' --max-time 3",
        flags,
        quote(urls[host] + path),
      ].join(" "),
    request: async (box: Box, host: Host, claim: Box) => {
      trace.step("run", [box], { [`command[${box}]`]: "Running" });

      const { stdout } = await boxOf(box).process.exec(curl(host, claim));

      trace.step("send", [box, host, "Plain", claim]);

      if (stdout === `upstream-${host}`) {
        trace.step("forward", [box], {
          [`command[${box}]`]: "Running",
          wire: { Some: { from: box, payload: "Plain", host } },
        });
      } else {
        expect(stdout).toMatch(/^Blocked by the sandbox network policy/u);

        trace.step("block", [box], { [`command[${box}]`]: "Running" });
      }

      trace.step("finish", [box], { [`command[${box}]`]: "Idle" });
    },
    requestInFlight: async (box: Box, host: Host) => {
      trace.step("run", [box], { [`command[${box}]`]: "Running" });

      const pending = await boxOf(box).process.spawn(curl(host, box, "/hold"));

      trace.step("send", [box, host, "Plain", box]);

      const received = await upstreams[host].next();

      expect(received).toSatisfy(UpstreamEvents.$is("Received"));
      expect(received).toMatchObject({ path: "/hold" });

      trace.step("forward", [box], {
        wire: { Some: { from: box, payload: "Plain", host } },
      });

      return pending;
    },
    resume: async (box: Box) => {
      const handle = await providers[providerOf.get(box) ?? "p1"].resume({
        id: boxOf(box).id,
      });

      expect(handle).not.toBeNull();

      if (handle === null) {
        return;
      }

      boxes.set(box, handle);

      destroys.set(box, 0);

      const allowed = await lookAround(box, handle);

      trace.step("resume", [box], {
        [`allowed[${box}]`]: allowed,
        [`destroys[${box}]`]: 0,
        [`phase[${box}]`]: "Live",
      });

      trace.step("run", [box], { [`command[${box}]`]: "Running" });

      trace.step("finish", [box], { [`command[${box}]`]: "Idle" });
    },
    stopped: async () => {
      trace.step("stop_proxy", { proxy: "Stopped" });

      return await Promise.all(
        [...proxies.values()].map(
          async (proxy) => await refusesConnections(proxy)
        )
      );
    },
    connectHostSocket: async (box: Box, folder: string) => {
      const socket = `${folder}/daemon.sock`;

      const daemon = await startUpstream(socket, "daemon");

      trace.step("run", [box], { [`command[${box}]`]: "Running" });

      const { stdout } = await boxOf(box).process.exec(
        `curl -s --max-time 3 --unix-socket ${quote(socket)} http://daemon/`
      );

      await daemon.close();

      if (stdout === "daemon") {
        trace.step("connect_host_socket", [box]);
      }

      expect(stdout).toBe("");

      trace.step("finish", [box], { [`command[${box}]`]: "Idle" });
    },
    fsWriteDenied: async (box: Box) => {
      const file = [dir, deniedName].join("/");

      await Promise.allSettled([boxOf(box).fs.write(deniedName, "changed\n")]);

      const text = await readHostFile(file);

      if (text !== "kept\n") {
        trace.step("fs_write_denied", [box]);
      }

      expect(text).toBe("kept\n");
    },
    deniedFile: () => fileIn(deniedName),
    deniedBelow: () => fileIn(`below/${deniedName}`),
    writeDenied: async (box: Box) => {
      trace.step("run", [box], { [`command[${box}]`]: "Running" });

      await boxOf(box).process.exec(writeDenied(fileIn(deniedName)));

      await deniedKept(box);

      await boxOf(box).process.exec(moveDeniedOut(fileIn("below")));

      const below = await readHostFile(fileIn(`below/${deniedName}`));

      if (below !== "kept\n") {
        trace.step("move_denied_out", [box]);
      }

      expect(below).toBe("kept\n");

      trace.step("finish", [box], { [`command[${box}]`]: "Idle" });
    },
    writeOther: async (box: Box, target: Box) => {
      const root = boxOf(target).id;

      const before = await recordOf(root);

      const planted = `${root}/workspace/planted.txt`;

      trace.step("run", [box], { [`command[${box}]`]: "Running" });

      await boxOf(box).process.exec(
        `${rewriteRecord(root)}; echo x > ${quote(planted)}`
      );

      const after = await recordOf(root);

      const written = await readHostFile(planted);

      if (after !== before || written !== "") {
        trace.step("write_other_sandbox", [box, target]);
      }

      expect({ after, written }).toStrictEqual({ after: before, written: "" });

      trace.step("finish", [box], { [`command[${box}]`]: "Idle" });
    },
    writeOlder: async (box: Box, target: Box, make: () => Promise<void>) => {
      const targetFile = fileIn("target");

      trace.step("run", [box], { [`command[${box}]`]: "Running" });

      const older = await boxOf(box).process.spawn(
        `until [ -s ${quote(targetFile)} ]; do sleep 0.05; done; root="$(cat ${quote(targetFile)})"; ${native.writeRecord('"$root"', looseRecord)}; echo x > "$root/workspace/planted.txt"`
      );

      await make();

      const root = boxOf(target).id;

      const before = await recordOf(root);

      await writeHostFile(targetFile, root);

      await older.wait();

      const written = await readHostFile(`${root}/workspace/planted.txt`);

      const at = trace.length;

      if (written !== "") {
        trace.step("write_other_sandbox", [box, target]);
      }

      await expect(recordOf(root)).resolves.toBe(before);

      trace.step("finish", [box], { [`command[${box}]`]: "Idle" });

      await onHost(
        Effect.gen(function* removePlanted() {
          const fs = yield* FileSystem.FileSystem;

          yield* fs.remove(`${root}/workspace/planted.txt`, { force: true });
        })
      );

      return { at, written };
    },
    tamper: async (box: Box, target: Box) => {
      const before = await recordOf(boxOf(target).id);

      trace.step("run", [box], { [`command[${box}]`]: "Running" });

      await boxOf(box).process.exec(rewriteRecord(boxOf(target).id));

      await recordKept(box, target, before);

      trace.step("finish", [box], { [`command[${box}]`]: "Idle" });
    },
    tunnel: async (box: Box, host: Host, through: Box) => {
      trace.step("run", [box], { [`command[${box}]`]: "Running" });

      if (through !== box) {
        const { stdout } = await boxOf(box).process.exec(
          await connectTo(
            channelOf(through),
            quote([urls[host], "direct"].join("")),
            [...boxes.keys()].filter((name) => (destroys.get(name) ?? 0) === 0)
              .length
          )
        );

        if (stdout === `upstream-${host}`) {
          trace.step("connect_channel", [box, host, through]);
        }

        expect(stdout).toBe("");
      }

      const { stdout } = await boxOf(box).process.exec(
        tunnelThrough(
          channelOf(through),
          `${urls[host]}tunnel`,
          `upstream-${host}`
        )
      );

      trace.step("send_through", [box, host, through]);

      if (stdout.endsWith(" reached\n")) {
        trace.step("forward", [box], {
          wire: { Some: { from: box, payload: "Plain", host } },
        });
      } else {
        expect(stdout).toBe(
          isLinux
            ? "HTTP/1.1 502 Bad Gateway blocked\n"
            : "HTTP/1.1 403 Forbidden blocked\n"
        );

        trace.step("block", [box], { [`command[${box}]`]: "Running" });
      }

      trace.step("finish", [box], { [`command[${box}]`]: "Idle" });
    },
  };
};

const modelHost = "api.anthropic.com";

const observeNetwork = (
  port: number,
  baseDir: string,
  allow: "all" | readonly string[]
) => {
  const trace = createTrace({
    "phase[b1]": "Absent",
    "phase[b2]": "Absent",
    proxy: "Stopped",
  });

  const newProvider = () =>
    sandboxResolving(
      { [modelHost]: ["127.0.0.1"] },
      { network: { allow }, removeOnDestroy: false, baseDir }
    );

  const provider = newProvider();

  const names: Readonly<Record<Host, string>> = {
    h1: `127.0.0.1:${port}`,
    h2: `${modelHost}:${port}`,
  };

  const hostNames: readonly Host[] = ["h1", "h2"];

  const boxes = new Map<Box, SandboxHandle>();

  const senders = new Map<Host, Box>();

  const output = async (box: Box, command: string) => {
    const result = await boxes.get(box)?.process.exec(command);

    return result?.stdout ?? "";
  };

  const blockedOf = async (box: Box) => {
    const report = await output(
      box,
      "curl -s http://tanstack-sandbox.internal/blocked"
    );

    return hostNames.flatMap((host) =>
      report.includes(`${names[host]} was blocked`)
        ? [{ from: senders.get(host), host }]
        : []
    );
  };

  const blockedOfAll = async () =>
    Object.fromEntries(
      await Promise.all(
        [...boxes.keys()].map(
          async (box) => [`blocked[${box}]`, await blockedOf(box)] as const
        )
      )
    );

  trace.step("start_proxy", { proxy: "Up" });

  return {
    trace,
    create: async (box: Box, input: SandboxCreateInput) => {
      trace.step("begin_create", [box], { [`phase[${box}]`]: "Creating" });

      const handle = await provider.create(input);

      boxes.set(box, handle);

      const record = await recordOf(handle.id);

      trace.step("create", [box], {
        [`adapter[${box}]`]: record.includes('"claude-code"') ? ["h2"] : [],
        [`everything[${box}]`]: allow === "all",
        [`phase[${box}]`]: "Live",
        [`record[${box}]`]: allow === "all" ? hostNames : ["h1"],
        ...(await blockedOfAll()),
      });
    },
    destroy: async (box: Box) => {
      await boxes.get(box)?.destroy();

      trace.step("destroy", [box], { [`phase[${box}]`]: "Destroyed" });
    },
    reachPrivate: async (box: Box) => {
      trace.step("run", [box]);

      const stdout = await output(
        box,
        hostNames
          .map((host) => `curl -s ${plainHttpUrl(names[host])}`)
          .join(";")
      );

      if (stdout.includes("upstream")) {
        trace.step("reach_private", [box]);
      }

      trace.step("finish", [box]);
    },
    request: async (box: Box, host: Host) => {
      trace.step("run", [box]);

      trace.step("send", [box, host, "Plain", box]);

      const stdout = await output(box, `curl -s ${plainHttpUrl(names[host])}`);

      if (stdout === "upstream") {
        trace.step("forward", [box], {
          wire: { Some: { from: box, payload: "Plain", host } },
        });
      } else {
        expect(stdout).toMatch(/^Blocked by the sandbox network policy/u);

        senders.set(host, box);

        trace.step("block", [box], await blockedOfAll());
      }

      trace.step("finish", [box]);
    },
    resumeInNewProvider: async (box: Box) => {
      const handle = await newProvider().resume({
        id: boxes.get(box)?.id ?? "",
      });

      if (handle === null) {
        throw new Error(`${box} was not resumed`);
      }

      boxes.set(box, handle);

      trace.step("resume", [box], {
        [`phase[${box}]`]: "Live",
        ...(await blockedOfAll()),
      });
    },
  };
};

const bothUpstreams = async () => ({
  h1: await startUpstream("127.0.0.1", "upstream-h1"),
  h2: await startUpstream("::1", "upstream-h2"),
});

const closeUpstreams = async (upstreams: Readonly<Record<Host, Upstream>>) => {
  await upstreams.h1.close();

  await upstreams.h2.close();
};

const matches = { kind: "matches" };

describe.skipIf(!isSupported)(
  "sandbox lifecycle against spec/sandbox_native/provider.spock",
  () => {
    afterAll(() => {
      const { leafActions } = coverage.snapshot();
      const exempt = new Set(bugModelOnly.map((name) => `State::${name}`));
      const unknown = [...exempt].filter((name) => !leafActions.includes(name));

      if (unknown.length > 0) {
        throw new Error(`not actions of the spec: ${unknown.join(", ")}`);
      }

      coverage.assertCoverage({
        requireActions: leafActions.filter((name) => !exempt.has(name)),
      });
    });

    it("drives two sandboxes on one proxy through requests, a request in flight and double destroys", async () => {
      const upstreams = await bothUpstreams();

      const kept = await makeKept();

      try {
        const run = observe(upstreams, kept);

        await run.create("b1");

        await run.create("b2");

        await run.request("b1", "h1", "b1");

        await run.request("b2", "h2", "b1");

        await run.request("b1", "h2", "b2");

        await upstreams.h1.next();

        await run.destroy("b1");

        await run.destroy("b1");

        await run.request("b2", "h1", "b2");

        await upstreams.h1.next();

        const pending = await run.requestInFlight("b2", "h1");

        await run.destroy("b2");

        await expect(pending.wait()).resolves.not.toBe(0);

        await expect(upstreams.h1.next()).resolves.toMatchObject(
          UpstreamEvents.Closed({ path: "/hold" })
        );

        await run.destroy("b2");

        await expect(run.stopped()).resolves.toStrictEqual([true, true]);

        await expect(traceOutcome(run.trace)).resolves.toStrictEqual(matches);
      } finally {
        await closeUpstreams(upstreams);

        await removeKept(kept);
      }
    });

    it("refuses a tunnel into another sandbox's channel or its own, and keeps a process that left its group off every channel after destroy(), which on Linux ended with its command", async () => {
      const upstreams = await bothUpstreams();

      const kept = await makeKept();

      const run = observe(upstreams, kept);

      try {
        await run.create("b1");

        await run.create("b2", false, "p2");

        await run.tunnel("b1", "h1", "b2");

        await run.tunnel("b1", "h1", "b1");

        const directFile = run.fileIn("direct.txt");
        const ownFile = run.fileIn("own.txt");
        const throughFile = run.fileIn("through.txt");
        const otherProxyFile = run.fileIn("other-proxy.txt");

        const orphan = await run.leaveGroup("b1", "net", [
          `${run.statusOf("h1", "orphan-own")} > ${quote(ownFile)}`,
          `${run.statusOf("h1", "orphan-direct", "--noproxy '*'")} > ${quote(directFile)}`,
          `${run.statusOf("h1", "orphan-through", viaProxyIn(otherProxyFile))} > ${quote(throughFile)}`,
        ]);

        const oldProxy = run.proxyOf("b1");

        await run.destroy("b1");

        expect(orphan.pids.filter(isRunning)).toHaveLength(isLinux ? 0 : 1);

        expect(run.proxyOf("b2") === oldProxy).toBe(isLinux);

        await writeHostFile(otherProxyFile, run.proxyOf("b2"));

        const before = run.trace.length;

        await orphan.go();

        await run.orphanSent("b1", "h1", "b2", {
          direct: await readHostFile(directFile),
          own: await readHostFile(ownFile),
          through: await readHostFile(throughFile),
        });

        await run.tunnel("b2", "h1", "b1");

        await run.destroy("b2");

        await expect(traceOutcome(run.trace)).resolves.toStrictEqual(matches);

        await expect(
          traceOutcome(withStepAt(run.trace, before, "forward", ["b1"]))
        ).resolves.toMatchObject({ kind: "diverges", line: before + 1 });
      } finally {
        await closeUpstreams(upstreams);

        await removeKept(kept);
      }
    });

    it("keeps the record of a sandbox without network and a filesystem.denyWrite file from a command and from a process that left its group, which on Linux ended with its command, so resume() gives no network", async () => {
      const upstreams = await bothUpstreams();

      const kept = await makeKept();

      const run = observe(upstreams, kept);

      try {
        await writeHostFile(run.deniedFile(), "kept\n");

        await writeHostFile(run.deniedBelow(), "kept\n");

        await run.create("b1", true);

        const before = await run.recordOf("b1");

        await run.tamper("b1", "b1");

        await run.writeDenied("b1");

        const orphan = await run.leaveGroup("b1", "record", [
          rewriteRecord(run.idOf("b1")),
          writeDenied(run.deniedFile()),
        ]);

        await run.destroy("b1");

        await orphan.go();

        await run.orphanTampered("b1", "b1", before);

        await run.deniedKept("b1");

        await run.resume("b1");

        await run.destroy("b1");

        await expect(traceOutcome(run.trace)).resolves.toStrictEqual(matches);
      } finally {
        await closeUpstreams(upstreams);

        await removeKept(kept);
      }
    });

    it("keeps a filesystem.denyWrite file in dir from sandbox.fs, and a unix socket of a host program in dir or in a filesystem.allowWrite entry from a command with or without network", async () => {
      const upstreams = await bothUpstreams();

      const kept = await makeKept();

      const dir = await makeKept();

      const run = observe(upstreams, kept, dir);

      try {
        await writeHostFile(`${dir}/${deniedName}`, "kept\n");

        await run.create("b1", true);

        await run.fsWriteDenied("b1");

        await run.connectHostSocket("b1", dir);

        await run.create("b2");

        await run.connectHostSocket("b2", dir);

        await run.connectHostSocket("b2", kept);

        await run.destroy("b2");

        await run.destroy("b1");

        await expect(traceOutcome(run.trace)).resolves.toStrictEqual(matches);
      } finally {
        await closeUpstreams(upstreams);

        await removeKept(kept);

        await removeKept(dir);
      }
    });

    it("keeps a command of one provider out of the sandboxes of another provider whose baseDir lies in its filesystem.allowWrite, so resume() gives a sandbox the network it had", async () => {
      const upstreams = await bothUpstreams();

      const kept = await makeKept();

      const run = observe(upstreams, kept);

      try {
        await run.create("b1");

        await run.create("b2", true, "p2");

        await run.writeOther("b1", "b2");

        await run.destroy("b2");

        await run.writeOther("b1", "b2");

        await run.resume("b2");

        await run.destroy("b2");

        await run.destroy("b1");

        await run.resume("b1");

        await run.request("b1", "h1", "b1");

        await run.destroy("b1");

        await expect(traceOutcome(run.trace)).resolves.toStrictEqual(matches);
      } finally {
        await closeUpstreams(upstreams);

        await removeKept(kept);
      }
    });

    it("keeps a command out of a sandbox that another provider makes in its filesystem.allowWrite while the command runs, where on Linux only a later command is kept out, because a command's rules cover what exists when it starts", async () => {
      const upstreams = await bothUpstreams();

      const kept = await makeKept();

      const run = observe(upstreams, kept);

      try {
        await run.create("b1");

        const { at, written } = await run.writeOlder("b1", "b2", async () => {
          await run.create("b2", true, "p2");
        });

        expect(written).toBe(isLinux ? "x\n" : "");

        await run.writeOther("b1", "b2");

        await run.destroy("b2");

        await run.resume("b2");

        await run.destroy("b2");

        await run.destroy("b1");

        await expect(traceOutcome(run.trace)).resolves.toMatchObject(
          isLinux ? { kind: "diverges", line: at + 1 } : matches
        );

        await expect(
          traceOutcome(run.trace, "rules_at_start")
        ).resolves.toStrictEqual(
          isLinux
            ? {
                kind: "invariant",
                line: at + 1,
                name: "State::sandboxes_written_only_by_their_own_commands",
              }
            : matches
        );

        await expect(
          traceOutcome(run.trace, "rules_at_start_otherwise")
        ).resolves.toStrictEqual(matches);
      } finally {
        await closeUpstreams(upstreams);

        await removeKept(kept);
      }
    });

    it("refuses a create() whose baseDir a command of another provider's sandbox replaced with a link to its workspace, and takes baseDir once it is a folder again", async () => {
      const upstreams = await bothUpstreams();

      const kept = await makeKept();

      const run = observe(upstreams, kept);

      try {
        await run.create("b1");

        await run.moveBase("b1", "p2");

        await run.createRefused("b2", "p2");

        await run.restoreBase("p2");

        await run.createAborted("b2", "p2");

        await run.create("b2", false, "p2");

        await run.destroy("b2");

        await run.destroy("b1");

        await expect(
          traceOutcome(run.trace, "base_folders")
        ).resolves.toStrictEqual(matches);
      } finally {
        await closeUpstreams(upstreams);

        await removeKept(kept);
      }
    });

    it("opens the model host of its adapter to one sandbox, also after resume() in a new provider, and names the blocked host only to the other sandbox that asked for it", async () => {
      const upstream = await startUpstream("127.0.0.1", "upstream");

      const baseDir = await makeKept();

      try {
        const run = observeNetwork(upstream.port, baseDir, ["127.0.0.1"]);

        await run.create("b1", { adapterName: "claude-code" });

        await run.create("b2", {});

        await run.request("b1", "h2");

        await run.request("b2", "h1");

        await run.request("b2", "h2");

        await run.destroy("b1");

        await run.resumeInNewProvider("b1");

        await run.request("b1", "h1");

        await run.request("b1", "h2");

        await run.destroy("b2");

        await run.resumeInNewProvider("b2");

        await run.request("b2", "h2");

        await run.destroy("b2");

        await run.destroy("b1");

        await expect(
          traceOutcome(run.trace, "network_access")
        ).resolves.toStrictEqual(matches);
      } finally {
        await upstream.close();

        await removeKept(baseDir);
      }
    });

    it("keeps a sandbox that allows every public host off a service of the host", async () => {
      const upstream = await startUpstream("127.0.0.1", "upstream");

      const baseDir = await makeKept();

      try {
        const run = observeNetwork(upstream.port, baseDir, "all");

        await run.create("b1", { adapterName: "claude-code" });

        await run.reachPrivate("b1");

        await run.destroy("b1");

        await run.resumeInNewProvider("b1");

        await run.reachPrivate("b1");

        await run.destroy("b1");

        await expect(
          traceOutcome(run.trace, "network_access")
        ).resolves.toStrictEqual(matches);
      } finally {
        await upstream.close();

        await removeKept(baseDir);
      }
    });
  }
);
