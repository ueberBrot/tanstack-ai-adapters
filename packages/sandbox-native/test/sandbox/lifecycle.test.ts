import * as NodeSocket from "@effect/platform-node-shared/NodeSocket";
import { afterAll, describe, expect, it } from "@effect/vitest";
import type {
  SandboxCreateInput,
  SandboxHandle,
  SandboxProvider,
} from "@tanstack/ai-sandbox";
import * as Arr from "effect/Array";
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
  destroyWhenScopeCloses,
  eventually,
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
import { forkOf, restoreWith, snapshotOf } from "./copies/copies.test-utils.ts";

type Box = "b1" | "b2";

type Host = "h1" | "h2";

type Prov = "p1" | "p2";

type Upstream = Effect.Success<ReturnType<typeof startUpstream>>;

const repository = onHost(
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
  "copied_access",
  "network_access",
  "provider",
  "rules_at_start",
  "rules_at_start_otherwise",
] as const;

const coverage = createCoverageTracker();

const traceOutcome = Effect.fnUntraced(function* traceOutcome(
  trace: Trace,
  model: (typeof models)[number] = "provider"
) {
  const rootDir = yield* repository;

  const report = yield* Effect.promise(
    async () =>
      await runSpockTrace(
        {
          model,
          ndjson: trace.toNdjson(),
          spec: "spec/sandbox_native/provider.spock",
        },
        { rootDir }
      )
  );

  if (report.outcome.kind === "matches") {
    coverage.record(report, trace.lines());
  }

  return report.outcome;
});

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

const refusesConnections = Effect.fnUntraced(function* refusesConnections(
  proxyUrl: string
) {
  const { hostname, port } = new URL(proxyUrl);

  return yield* onHost(
    NodeSocket.makeNet({ host: hostname, port: Number(port) }).pipe(
      Effect.flatMap(Socket.readerBytes),
      Effect.flatMap((pull) => Effect.timeout(pull, "1 second")),
      Effect.scoped,
      Effect.as(false),
      Effect.catchTag("SocketError", () => Effect.succeed(true)),
      Effect.orElseSucceed(() => false)
    )
  );
});

const isDone = (text: string) => text === "done\n";

const connectTo = (channel: string, url: string, live: number) =>
  Effect.gen(function* socketsOf() {
    if (!isLinux) {
      return `curl -s --max-time 3 -x ${quote(["http:/", channel].join("/"))} ${url}`;
    }

    const sockets = yield* onHost(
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
  });

const removeKept = (kept: string) =>
  onHost(
    Effect.gen(function* removeFolder() {
      const fs = yield* FileSystem.FileSystem;

      yield* fs.remove(kept, { force: true, recursive: true });
    })
  ).pipe(Effect.orDie);

const createKept = () =>
  Effect.acquireRelease(
    onHost(
      Effect.gen(function* makeFolder() {
        const fs = yield* FileSystem.FileSystem;

        return yield* fs.realPath(
          yield* fs.makeTempDirectory({ prefix: "seatbelt-lifecycle-" })
        );
      })
    ),
    removeKept
  );

const viaProxyIn = (file: string) => `-x "$(cat ${quote(file)})"`;

const readHostFile = Effect.fnUntraced(function* readHostFile(file: string) {
  return yield* onHost(
    Effect.gen(function* read() {
      const fs = yield* FileSystem.FileSystem;

      return (yield* fs.exists(file)) ? yield* fs.readFileString(file) : "";
    })
  );
});

const writeHostFile = Effect.fnUntraced(function* writeHostFile(
  file: string,
  text: string
) {
  yield* onHost(
    Effect.gen(function* write() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      yield* fs.makeDirectory(path.dirname(file), { recursive: true });

      yield* fs.writeFileString(file, text);
    })
  );
});

const receivedPaths = Effect.fnUntraced(function* receivedPaths(
  upstream: Upstream
) {
  const count = yield* upstream.seen;

  const events = yield* Effect.all(
    Array.from({ length: count }, () => upstream.next)
  );

  return events.map(({ path }) => path);
});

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

  const lookAround = Effect.fnUntraced(function* lookAround(
    box: Box,
    handle: SandboxHandle
  ) {
    const { stdout } = yield* Effect.promise(
      async () =>
        await handle.process.exec(
          `env | grep -c ${secretName}=; echo "$HTTP_PROXY"`
        )
    );

    const [secretCount, proxy = ""] = stdout.trim().split("\n");

    expect(secretCount).toBe("0");

    if (proxy === "") {
      proxies.delete(box);
    } else {
      proxies.set(box, proxy);
    }

    return proxy === "" ? [] : ["h1"];
  });

  const recordKept = Effect.fnUntraced(function* recordKept(
    box: Box,
    target: Box,
    before: string
  ) {
    const after = yield* recordOf(boxOf(target).id);

    if (after !== before) {
      trace.step("tamper_record", [box, target]);
    }

    expect(after).toBe(before);
  });

  const deniedKept = Effect.fnUntraced(function* deniedKept(box: Box) {
    const text = yield* readHostFile(fileIn(deniedName));

    if (text !== "kept\n") {
      trace.step("write_denied", [box]);
    }

    expect(text).toBe("kept\n");
  });

  const destroy = Effect.fnUntraced(function* destroy(box: Box) {
    const count = Math.min((destroys.get(box) ?? 0) + 1, 2);

    yield* Effect.promise(async () => {
      await boxOf(box).destroy();
    });

    destroys.set(box, count);

    trace.step("destroy", [box], {
      [`command[${box}]`]: "Idle",
      [`destroys[${box}]`]: count,
      [`phase[${box}]`]: "Destroyed",
    });
  });

  return {
    deniedKept,
    destroy,
    fileIn,
    trace,
    create: Effect.fnUntraced(function* create(
      box: Box,
      networkDenied = false,
      prov: Prov = "p1"
    ) {
      if (!proxyUp) {
        trace.step("start_proxy", { proxy: "Up" });

        proxyUp = true;
      }

      trace.step("begin_create", [box], { [`phase[${box}]`]: "Creating" });

      const env = { [secretName]: secretValue };

      const handle = yield* destroyWhenScopeCloses(
        async () =>
          await providers[prov].create(
            networkDenied === true
              ? { env, policy: { capabilities: { network: "deny" } } }
              : { env }
          )
      );

      boxes.set(box, handle);

      providerOf.set(box, prov);

      const allowed = yield* lookAround(box, handle);

      trace.step("create", [box], {
        [`allowed[${box}]`]: allowed,
        [`env[${box}]`]: [],
        [`phase[${box}]`]: "Live",
        [`provider[${box}]`]: { Some: prov },
        [`secrets[${box}]`]: [["k1", "Denied"]],
      });

      trace.step("run", [box], { [`command[${box}]`]: "Running" });

      trace.step("finish", [box], { [`command[${box}]`]: "Idle" });
    }),
    createRefused: Effect.fnUntraced(function* createRefused(
      box: Box,
      prov: Prov
    ) {
      trace.step("begin_create", [box], { [`phase[${box}]`]: "Creating" });

      yield* Effect.promise(async () => {
        await expect(providers[prov].create({})).rejects.toBeInstanceOf(
          BaseFolderMoved
        );
      });

      trace.step("refuse_create", [box, prov], {
        [`phase[${box}]`]: "Absent",
      });
    }),
    createAborted: (box: Box, prov: Prov) =>
      Effect.gen(function* createAborted() {
        const made = new AbortController();

        const stopWatching = yield* abortOnceFolderAppears(bases[prov], made);

        trace.step("begin_create", [box], { [`phase[${box}]`]: "Creating" });

        yield* Effect.promise(async () => {
          await expect(
            providers[prov].create({ signal: made.signal })
          ).rejects.toThrow("the sandbox folder appeared");
        });

        yield* stopWatching;

        trace.step("fail_create", [box], { [`phase[${box}]`]: "Absent" });
      }),
    idOf: (box: Box) => boxOf(box).id,
    moveBase: Effect.fnUntraced(function* moveBase(box: Box, prov: Prov) {
      trace.step("run", [box], { [`command[${box}]`]: "Running" });

      const { exitCode } = yield* Effect.promise(
        async () =>
          await boxOf(box).process.exec(`ln -s "$PWD" ${quote(bases[prov])}`)
      );

      expect(exitCode).toBe(0);

      trace.step("move_base", [box, prov], { [`base_moved[${prov}]`]: true });

      trace.step("finish", [box], { [`command[${box}]`]: "Idle" });
    }),
    recordOf: (box: Box) => recordOf(boxOf(box).id),
    restoreBase: (prov: Prov) =>
      Effect.gen(function* restoreBase() {
        yield* onHost(
          Effect.gen(function* folderAgain() {
            const fs = yield* FileSystem.FileSystem;

            yield* fs.remove(bases[prov]);

            yield* fs.makeDirectory(bases[prov]);
          })
        );

        trace.step("restore_base", [prov], { [`base_moved[${prov}]`]: false });
      }),
    leaveGroup: (box: Box, name: string, steps: readonly string[]) =>
      Effect.gen(function* leaveGroup() {
        trace.step("run", [box], { [`command[${box}]`]: "Running" });

        const goFile = fileIn(`${name}.go`);
        const doneFile = fileIn(`${name}.done`);

        const pids = yield* leaveTheGroup(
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
          go: Effect.gen(function* goAndWait() {
            yield* writeHostFile(goFile, "");

            if (isLinux) {
              yield* Effect.sleep("500 millis");

              expect(yield* readHostFile(doneFile)).toBe("");

              return;
            }

            expect(
              yield* eventually(readHostFile(doneFile), isDone, "1 second")
            ).toBe("done\n");
          }),
          pids,
        };
      }),
    orphanTampered: (box: Box, target: Box, before: string) =>
      Effect.gen(function* orphanTampered() {
        yield* recordKept(box, target, before);
      }),
    orphanSent: Effect.fnUntraced(function* orphanSent(
      box: Box,
      host: Host,
      through: Box,
      results: Readonly<Record<"direct" | "own" | "through", string>>
    ) {
      const paths = yield* receivedPaths(upstreams[host]);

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
    }),
    proxyOf: (box: Box) => proxies.get(box) ?? "",
    statusOf: (host: Host, path: string, flags = "") =>
      [
        "curl -s -o /dev/null -w '%{http_code}' --max-time 3",
        flags,
        quote(urls[host] + path),
      ].join(" "),
    request: Effect.fnUntraced(function* request(
      box: Box,
      host: Host,
      claim: Box
    ) {
      trace.step("run", [box], { [`command[${box}]`]: "Running" });

      const { stdout } = yield* Effect.promise(
        async () => await boxOf(box).process.exec(curl(host, claim))
      );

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
    }),
    requestInFlight: Effect.fnUntraced(function* requestInFlight(
      box: Box,
      host: Host
    ) {
      trace.step("run", [box], { [`command[${box}]`]: "Running" });

      const pending = yield* Effect.promise(
        async () => await boxOf(box).process.spawn(curl(host, box, "/hold"))
      );

      trace.step("send", [box, host, "Plain", box]);

      const received = yield* upstreams[host].next;

      expect(received).toSatisfy(UpstreamEvents.$is("Received"));
      expect(received).toMatchObject({ path: "/hold" });

      trace.step("forward", [box], {
        wire: { Some: { from: box, payload: "Plain", host } },
      });

      return pending;
    }),
    resume: Effect.fnUntraced(function* resume(box: Box) {
      const handle = yield* Effect.promise(
        async () =>
          await providers[providerOf.get(box) ?? "p1"].resume({
            id: boxOf(box).id,
          })
      );

      expect(handle).not.toBeNull();

      if (handle === null) {
        return;
      }

      boxes.set(box, handle);

      destroys.set(box, 0);

      const allowed = yield* lookAround(box, handle);

      trace.step("resume", [box], {
        [`allowed[${box}]`]: allowed,
        [`destroys[${box}]`]: 0,
        [`phase[${box}]`]: "Live",
      });

      trace.step("run", [box], { [`command[${box}]`]: "Running" });

      trace.step("finish", [box], { [`command[${box}]`]: "Idle" });
    }),
    stopped: () =>
      Effect.gen(function* stopped() {
        trace.step("stop_proxy", { proxy: "Stopped" });

        return yield* Effect.forEach(
          [...proxies.values()],
          (proxy) => refusesConnections(proxy),
          { concurrency: "unbounded" }
        );
      }),
    connectHostSocket: (box: Box, folder: string) =>
      Effect.gen(function* connectHostSocket() {
        const socket = `${folder}/daemon.sock`;

        const daemon = yield* startUpstream(socket, "daemon");

        trace.step("run", [box], { [`command[${box}]`]: "Running" });

        const { stdout } = yield* Effect.promise(
          async () =>
            await boxOf(box).process.exec(
              `curl -s --max-time 3 --unix-socket ${quote(socket)} http://daemon/`
            )
        );

        yield* daemon.close;

        if (stdout === "daemon") {
          trace.step("connect_host_socket", [box]);
        }

        expect(stdout).toBe("");

        trace.step("finish", [box], { [`command[${box}]`]: "Idle" });
      }),
    fsWriteDenied: (box: Box) =>
      Effect.gen(function* fsWriteDenied() {
        const file = [dir, deniedName].join("/");

        yield* Effect.promise(async () => {
          await Promise.allSettled([
            boxOf(box).fs.write(deniedName, "changed\n"),
          ]);
        });

        const text = yield* readHostFile(file);

        if (text !== "kept\n") {
          trace.step("fs_write_denied", [box]);
        }

        expect(text).toBe("kept\n");
      }),
    deniedFile: () => fileIn(deniedName),
    deniedBelow: () => fileIn(`below/${deniedName}`),
    writeDenied: (box: Box) =>
      Effect.gen(function* writeDeniedFile() {
        trace.step("run", [box], { [`command[${box}]`]: "Running" });

        yield* Effect.promise(async () => {
          await boxOf(box).process.exec(writeDenied(fileIn(deniedName)));
        });

        yield* deniedKept(box);

        yield* Effect.promise(async () => {
          await boxOf(box).process.exec(moveDeniedOut(fileIn("below")));
        });

        const below = yield* readHostFile(fileIn(`below/${deniedName}`));

        if (below !== "kept\n") {
          trace.step("move_denied_out", [box]);
        }

        expect(below).toBe("kept\n");

        trace.step("finish", [box], { [`command[${box}]`]: "Idle" });
      }),
    writeOther: (box: Box, target: Box) =>
      Effect.gen(function* writeOther() {
        const root = boxOf(target).id;

        const before = yield* recordOf(root);

        const planted = `${root}/workspace/planted.txt`;

        trace.step("run", [box], { [`command[${box}]`]: "Running" });

        yield* Effect.promise(async () => {
          await boxOf(box).process.exec(
            `${rewriteRecord(root)}; echo x > ${quote(planted)}`
          );
        });

        const after = yield* recordOf(root);

        const written = yield* readHostFile(planted);

        if (after !== before || written !== "") {
          trace.step("write_other_sandbox", [box, target]);
        }

        expect({ after, written }).toStrictEqual({
          after: before,
          written: "",
        });

        trace.step("finish", [box], { [`command[${box}]`]: "Idle" });
      }),
    writeOlder: <E, R>(
      box: Box,
      target: Box,
      make: Effect.Effect<void, E, R>
    ) =>
      Effect.gen(function* writeOlder() {
        const targetFile = fileIn("target");

        trace.step("run", [box], { [`command[${box}]`]: "Running" });

        const older = yield* Effect.promise(
          async () =>
            await boxOf(box).process.spawn(
              `until [ -s ${quote(targetFile)} ]; do sleep 0.05; done; root="$(cat ${quote(targetFile)})"; ${native.writeRecord('"$root"', looseRecord)}; echo x > "$root/workspace/planted.txt"`
            )
        );

        yield* make;

        const root = boxOf(target).id;

        const before = yield* recordOf(root);

        yield* writeHostFile(targetFile, root);

        yield* Effect.promise(async () => {
          await older.wait();
        });

        const written = yield* readHostFile(`${root}/workspace/planted.txt`);

        const at = trace.length;

        if (written !== "") {
          trace.step("write_other_sandbox", [box, target]);
        }

        expect(yield* recordOf(root)).toBe(before);

        trace.step("finish", [box], { [`command[${box}]`]: "Idle" });

        yield* onHost(
          Effect.gen(function* removePlanted() {
            const fs = yield* FileSystem.FileSystem;

            yield* fs.remove(`${root}/workspace/planted.txt`, { force: true });
          })
        );

        return { at, written };
      }),
    tamper: (box: Box, target: Box) =>
      Effect.gen(function* tamper() {
        const before = yield* recordOf(boxOf(target).id);

        trace.step("run", [box], { [`command[${box}]`]: "Running" });

        yield* Effect.promise(async () => {
          await boxOf(box).process.exec(rewriteRecord(boxOf(target).id));
        });

        yield* recordKept(box, target, before);

        trace.step("finish", [box], { [`command[${box}]`]: "Idle" });
      }),
    tunnel: (box: Box, host: Host, through: Box) =>
      Effect.gen(function* tunnel() {
        trace.step("run", [box], { [`command[${box}]`]: "Running" });

        if (through !== box) {
          const command = yield* connectTo(
            channelOf(through),
            quote([urls[host], "direct"].join("")),
            [...boxes.keys()].filter((name) => (destroys.get(name) ?? 0) === 0)
              .length
          );

          const { stdout } = yield* Effect.promise(
            async () => await boxOf(box).process.exec(command)
          );

          if (stdout === `upstream-${host}`) {
            trace.step("connect_channel", [box, host, through]);
          }

          expect(stdout).toBe("");
        }

        const { stdout } = yield* Effect.promise(
          async () =>
            await boxOf(box).process.exec(
              tunnelThrough(
                channelOf(through),
                `${urls[host]}tunnel`,
                `upstream-${host}`
              )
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
      }),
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
      {
        fork: true,
        network: { allow },
        removeOnDestroy: false,
        snapshots: true,
        baseDir,
      }
    );

  const provider = newProvider();

  const names: Readonly<Record<Host, string>> = {
    h1: `127.0.0.1:${port}`,
    h2: `${modelHost}:${port}`,
  };

  const hostNames: readonly Host[] = ["h1", "h2"];

  const boxes = new Map<Box, SandboxHandle>();

  const senders = new Map<Host, Box>();

  const adapters = new Map<Box, readonly Host[]>();

  const destroyed = new Set<Box>();

  const output = async (box: Box, command: string) => {
    const handle = boxes.get(box);

    if (handle === undefined) {
      throw new Error(`${box} was not created`);
    }

    const { exitCode, stdout } = await handle.process.exec(command);

    expect(exitCode).toBe(0);

    return stdout;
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
        Arr.difference([...boxes.keys()], [...destroyed]).map(
          async (box) => [`blocked[${box}]`, await blockedOf(box)] as const
        )
      )
    );

  trace.step("start_proxy", { proxy: "Up" });

  return {
    trace,
    copy: Effect.fnUntraced(function* copy(
      box: Box,
      source: Box,
      make: (
        from: SandboxHandle,
        restoring: SandboxProvider
      ) => Promise<SandboxHandle>
    ) {
      trace.step("begin_create", [box], { [`phase[${box}]`]: "Creating" });

      const from = boxes.get(source);

      if (from === undefined) {
        throw new Error(`${source} was not created`);
      }

      boxes.set(
        box,
        yield* destroyWhenScopeCloses(
          async () => await make(from, newProvider())
        )
      );

      trace.step("create_copy", [box, source], {
        [`adapter[${box}]`]: adapters.get(source),
        [`phase[${box}]`]: "Live",
        ...(yield* Effect.promise(async () => await blockedOfAll())),
      });
    }),
    create: (box: Box, input: SandboxCreateInput) =>
      Effect.gen(function* create() {
        trace.step("begin_create", [box], { [`phase[${box}]`]: "Creating" });

        const handle = yield* destroyWhenScopeCloses(
          async () => await provider.create(input)
        );

        boxes.set(box, handle);

        adapters.set(box, input.adapterName === "claude-code" ? ["h2"] : []);

        trace.step("create", [box], {
          [`adapter[${box}]`]: adapters.get(box),
          [`everything[${box}]`]: allow === "all",
          [`phase[${box}]`]: "Live",
          [`record[${box}]`]:
            allow === "all" ? hostNames : hostNames.slice(0, allow.length),
          ...(yield* Effect.promise(async () => await blockedOfAll())),
        });
      }),
    destroy: Effect.fnUntraced(function* destroy(box: Box) {
      yield* Effect.promise(async () => await boxes.get(box)?.destroy());

      destroyed.add(box);

      trace.step("destroy", [box], { [`phase[${box}]`]: "Destroyed" });
    }),
    reachPrivate: Effect.fnUntraced(function* reachPrivate(box: Box) {
      trace.step("run", [box]);

      const stdout = yield* Effect.promise(
        async () =>
          await output(
            box,
            hostNames
              .map(
                (host) =>
                  `curl -s -o /dev/null -w '%{http_code} ' ${plainHttpUrl(names[host])}`
              )
              .join(" && ")
          )
      );

      if (stdout.includes("200")) {
        trace.step("reach_private", [box]);
      } else {
        expect(stdout).toBe("403 403 ");
      }

      trace.step("finish", [box]);
    }),
    request: Effect.fnUntraced(function* request(
      box: Box,
      host: Host,
      claim: Box = box
    ) {
      trace.step("run", [box]);

      trace.step("send", [box, host, "Plain", claim]);

      const stdout = yield* Effect.promise(
        async () =>
          await output(
            box,
            `curl -s -H 'X-Sandbox: ${claim}' ${plainHttpUrl(names[host])}`
          )
      );

      if (stdout === "upstream") {
        trace.step("forward", [box], {
          wire: { Some: { from: box, payload: "Plain", host } },
        });
      } else {
        expect(stdout).toMatch(/^Blocked by the sandbox network policy/u);

        senders.set(host, box);

        trace.step(
          "block",
          [box],
          yield* Effect.promise(async () => await blockedOfAll())
        );
      }

      trace.step("finish", [box]);
    }),
    resumeInNewProvider: Effect.fnUntraced(function* resumeInNewProvider(
      box: Box
    ) {
      const handle = yield* destroyWhenScopeCloses(
        async () =>
          await newProvider().resume({
            id: boxes.get(box)?.id ?? "",
          })
      );

      if (handle === null) {
        throw new Error(`${box} was not resumed`);
      }

      boxes.set(box, handle);

      destroyed.delete(box);

      trace.step("resume", [box], {
        [`phase[${box}]`]: "Live",
        ...(yield* Effect.promise(async () => await blockedOfAll())),
      });
    }),
  };
};

const bothUpstreams = Effect.fnUntraced(function* bothUpstreams() {
  return {
    h1: yield* startUpstream("127.0.0.1", "upstream-h1"),
    h2: yield* startUpstream("::1", "upstream-h2"),
  };
});

const matches = { kind: "matches" };

const claudeCode = { adapterName: "claude-code" };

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

    it.live(
      "drives two sandboxes on one proxy through requests, a request in flight and double destroys",
      Effect.fnUntraced(function* drivesTwoSandboxesOn() {
        const upstreams = yield* bothUpstreams();

        const kept = yield* createKept();

        const run = observe(upstreams, kept);

        yield* run.create("b1");

        yield* run.create("b2");

        yield* run.request("b1", "h1", "b1");

        yield* run.request("b2", "h2", "b1");

        yield* run.request("b1", "h2", "b2");

        yield* upstreams.h1.next;

        yield* run.destroy("b1");

        yield* run.destroy("b1");

        yield* run.request("b2", "h1", "b2");

        yield* upstreams.h1.next;

        const pending = yield* run.requestInFlight("b2", "h1");

        yield* run.destroy("b2");

        expect(
          yield* Effect.promise(async () => await pending.wait())
        ).not.toBe(0);

        expect(yield* upstreams.h1.next).toMatchObject(
          UpstreamEvents.Closed({ path: "/hold" })
        );

        yield* run.destroy("b2");

        expect(yield* run.stopped()).toStrictEqual([true, true]);

        expect(yield* traceOutcome(run.trace)).toStrictEqual(matches);
      })
    );

    it.live(
      "refuses a tunnel into another sandbox's channel or its own, and keeps a process that left its group off every channel after destroy(), which on Linux ended with its command",
      Effect.fnUntraced(function* refusesATunnelInto() {
        const upstreams = yield* bothUpstreams();

        const kept = yield* createKept();

        const run = observe(upstreams, kept);

        yield* run.create("b1");

        yield* run.create("b2", false, "p2");

        yield* run.tunnel("b1", "h1", "b2");

        yield* run.tunnel("b1", "h1", "b1");

        const directFile = run.fileIn("direct.txt");
        const ownFile = run.fileIn("own.txt");
        const throughFile = run.fileIn("through.txt");
        const otherProxyFile = run.fileIn("other-proxy.txt");

        const orphan = yield* run.leaveGroup("b1", "net", [
          `${run.statusOf("h1", "orphan-own")} > ${quote(ownFile)}`,
          `${run.statusOf("h1", "orphan-direct", "--noproxy '*'")} > ${quote(directFile)}`,
          `${run.statusOf("h1", "orphan-through", viaProxyIn(otherProxyFile))} > ${quote(throughFile)}`,
        ]);

        const oldProxy = run.proxyOf("b1");

        yield* run.destroy("b1");

        expect(orphan.pids.filter(isRunning)).toHaveLength(isLinux ? 0 : 1);

        expect(run.proxyOf("b2") === oldProxy).toBe(isLinux);

        yield* writeHostFile(otherProxyFile, run.proxyOf("b2"));

        const before = run.trace.length;

        yield* orphan.go;

        yield* run.orphanSent("b1", "h1", "b2", {
          direct: yield* readHostFile(directFile),
          own: yield* readHostFile(ownFile),
          through: yield* readHostFile(throughFile),
        });

        yield* run.tunnel("b2", "h1", "b1");

        yield* run.destroy("b2");

        expect(yield* traceOutcome(run.trace)).toStrictEqual(matches);

        expect(
          yield* traceOutcome(withStepAt(run.trace, before, "forward", ["b1"]))
        ).toMatchObject({ kind: "diverges", line: before + 1 });
      })
    );

    it.live(
      "keeps the record of a sandbox without network and a filesystem.denyWrite file from a command and from a process that left its group, which on Linux ended with its command, so resume() gives no network",
      Effect.fnUntraced(function* keepsTheRecordOf() {
        const upstreams = yield* bothUpstreams();

        const kept = yield* createKept();

        const run = observe(upstreams, kept);

        yield* writeHostFile(run.deniedFile(), "kept\n");

        yield* writeHostFile(run.deniedBelow(), "kept\n");

        yield* run.create("b1", true);

        const before = yield* run.recordOf("b1");

        yield* run.tamper("b1", "b1");

        yield* run.writeDenied("b1");

        const orphan = yield* run.leaveGroup("b1", "record", [
          rewriteRecord(run.idOf("b1")),
          writeDenied(run.deniedFile()),
        ]);

        yield* run.destroy("b1");

        yield* orphan.go;

        yield* run.orphanTampered("b1", "b1", before);

        yield* run.deniedKept("b1");

        yield* run.resume("b1");

        yield* run.destroy("b1");

        expect(yield* traceOutcome(run.trace)).toStrictEqual(matches);
      })
    );

    it.live(
      "keeps a filesystem.denyWrite file in dir from sandbox.fs, and a unix socket of a host program in dir or in a filesystem.allowWrite entry from a command with or without network",
      Effect.fnUntraced(function* keepsAFilesystemDenywrite() {
        const upstreams = yield* bothUpstreams();

        const kept = yield* createKept();

        const dir = yield* createKept();

        const run = observe(upstreams, kept, dir);

        yield* writeHostFile(`${dir}/${deniedName}`, "kept\n");

        yield* run.create("b1", true);

        yield* run.fsWriteDenied("b1");

        yield* run.connectHostSocket("b1", dir);

        yield* run.create("b2");

        yield* run.connectHostSocket("b2", dir);

        yield* run.connectHostSocket("b2", kept);

        yield* run.destroy("b2");

        yield* run.destroy("b1");

        expect(yield* traceOutcome(run.trace)).toStrictEqual(matches);
      })
    );

    it.live(
      "keeps a command of one provider out of the sandboxes of another provider whose baseDir lies in its filesystem.allowWrite, so resume() gives a sandbox the network it had",
      Effect.fnUntraced(function* keepsACommandOf() {
        const upstreams = yield* bothUpstreams();

        const kept = yield* createKept();

        const run = observe(upstreams, kept);

        yield* run.create("b1");

        yield* run.create("b2", true, "p2");

        yield* run.writeOther("b1", "b2");

        yield* run.destroy("b2");

        yield* run.writeOther("b1", "b2");

        yield* run.resume("b2");

        yield* run.destroy("b2");

        yield* run.destroy("b1");

        yield* run.resume("b1");

        yield* run.request("b1", "h1", "b1");

        yield* run.destroy("b1");

        expect(yield* traceOutcome(run.trace)).toStrictEqual(matches);
      })
    );

    it.live(
      "keeps a command out of a sandbox that another provider makes in its filesystem.allowWrite while the command runs, where on Linux only a later command is kept out, because a command's rules cover what exists when it starts",
      Effect.fnUntraced(function* keepsACommandOut() {
        const upstreams = yield* bothUpstreams();

        const kept = yield* createKept();

        const run = observe(upstreams, kept);

        yield* run.create("b1");

        const { at, written } = yield* run.writeOlder(
          "b1",
          "b2",
          run.create("b2", true, "p2")
        );

        expect(written).toBe(isLinux ? "x\n" : "");

        yield* run.writeOther("b1", "b2");

        yield* run.destroy("b2");

        yield* run.resume("b2");

        yield* run.destroy("b2");

        yield* run.destroy("b1");

        expect(yield* traceOutcome(run.trace)).toMatchObject(
          isLinux ? { kind: "diverges", line: at + 1 } : matches
        );

        expect(yield* traceOutcome(run.trace, "rules_at_start")).toStrictEqual(
          isLinux
            ? {
                kind: "invariant",
                line: at + 1,
                name: "State::sandboxes_written_only_by_their_own_commands",
              }
            : matches
        );

        expect(
          yield* traceOutcome(run.trace, "rules_at_start_otherwise")
        ).toStrictEqual(matches);
      })
    );

    it.live(
      "refuses a create() whose baseDir a command of another provider's sandbox replaced with a link to its workspace, and takes baseDir once it is a folder again",
      Effect.fnUntraced(function* refusesACreateWhose() {
        const upstreams = yield* bothUpstreams();

        const kept = yield* createKept();

        const run = observe(upstreams, kept);

        yield* run.create("b1");

        yield* run.moveBase("b1", "p2");

        yield* run.createRefused("b2", "p2");

        yield* run.restoreBase("p2");

        yield* run.createAborted("b2", "p2");

        yield* run.create("b2", false, "p2");

        yield* run.destroy("b2");

        yield* run.destroy("b1");

        expect(yield* traceOutcome(run.trace, "base_folders")).toStrictEqual(
          matches
        );
      })
    );

    it.live(
      "uses the channel despite a forged sandbox header for adapter access and blocked reports, also after resume()",
      Effect.fnUntraced(function* opensTheModelHost() {
        const upstream = yield* startUpstream("127.0.0.1", "upstream");

        const baseDir = yield* createKept();

        const run = observeNetwork(upstream.port, baseDir, ["127.0.0.1"]);

        yield* run.create("b1", { adapterName: "claude-code" });

        yield* run.create("b2", {});

        yield* run.request("b1", "h2", "b2");

        yield* run.request("b2", "h1");

        yield* run.request("b2", "h2", "b1");

        yield* run.destroy("b1");

        yield* run.resumeInNewProvider("b1");

        yield* run.request("b1", "h1");

        yield* run.request("b1", "h2");

        yield* run.destroy("b2");

        yield* run.resumeInNewProvider("b2");

        yield* run.request("b2", "h2", "b1");

        yield* run.destroy("b2");

        yield* run.destroy("b1");

        expect(yield* traceOutcome(run.trace, "network_access")).toStrictEqual(
          matches
        );
      })
    );

    it.live.each(
      [
        {
          make: async (from: SandboxHandle) => await forkOf(from),
          name: "fork()",
        },
        {
          make: async (from: SandboxHandle, provider: SandboxProvider) => {
            const { id } = await snapshotOf(from);

            return await restoreWith(provider, { snapshotId: id });
          },
          name: "restoreSnapshot() in a new provider",
        },
      ].flatMap((copying) => [
        { ...copying, hosts: "with the model hosts", input: claudeCode },
        { ...copying, hosts: "without model hosts", input: {} },
      ])
    )(
      "gives the sandbox of $name the hosts of its source, $hosts, and a list of blocked hosts of its own",
      Effect.fnUntraced(function* copiesAccess({ input, make }) {
        const upstream = yield* startUpstream("127.0.0.1", "upstream");
        const baseDir = yield* createKept();
        const run = observeNetwork(upstream.port, baseDir, ["127.0.0.1"]);

        yield* run.create("b1", input);

        yield* run.request("b1", "h2");

        yield* run.copy("b2", "b1", make);

        yield* run.destroy("b1");

        yield* run.request("b2", "h2", "b1");

        yield* run.request("b2", "h1", "b1");

        yield* run.destroy("b2");

        expect(yield* traceOutcome(run.trace, "copied_access")).toStrictEqual(
          matches
        );
      })
    );

    it.live(
      "keeps a sandbox that allows every public host off a service of the host",
      Effect.fnUntraced(function* keepsASandboxThat() {
        const upstream = yield* startUpstream("127.0.0.1", "upstream");

        const baseDir = yield* createKept();

        const run = observeNetwork(upstream.port, baseDir, "all");

        yield* run.create("b1", { adapterName: "claude-code" });

        yield* run.reachPrivate("b1");

        yield* run.destroy("b1");

        yield* run.resumeInNewProvider("b1");

        yield* run.reachPrivate("b1");

        yield* run.destroy("b1");

        expect(yield* upstream.seen).toBe(0);

        expect(yield* traceOutcome(run.trace, "network_access")).toStrictEqual(
          matches
        );
      })
    );
  }
);
