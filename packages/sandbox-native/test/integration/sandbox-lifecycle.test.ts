import * as NodeSocket from "@effect/platform-node-shared/NodeSocket";
import { describe, expect, it } from "@effect/vitest";
import type { SandboxHandle, SandboxProvider } from "@tanstack/ai-sandbox";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Socket from "effect/socket/Socket";
import { createTrace } from "vitest-spock";
import type { Trace } from "vitest-spock";
import { runSpockTrace } from "vitest-spock/node";

import { seatbeltSandbox } from "../../src/seatbelt.ts";
import { onHost, plainHttpUrl, startUpstream } from "./seatbelt.test-utils.ts";

type Box = "b1" | "b2";

type Host = "h1" | "h2";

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

const secretValue = "real-k1-value";

const traceOutcome = async (trace: Trace) => {
  const { outcome } = await runSpockTrace(
    {
      model: "provider",
      ndjson: trace.toNdjson(),
      spec: "spec/sandbox-native.spock",
    },
    { rootDir: repository }
  );

  return outcome;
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

const observe = (upstreams: Readonly<Record<Host, Upstream>>) => {
  const trace = createTrace({
    "phase[b1]": "Absent",
    "phase[b2]": "Absent",
    proxy: "Stopped",
  });

  const provider: SandboxProvider = seatbeltSandbox({
    network: { allow: ["127.0.0.1"] },
    passEnv: [secretName],
    secrets: { deny: { env: [secretName] } },
  });

  const boxes = new Map<Box, SandboxHandle>();
  const destroys = new Map<Box, number>();
  const proxies = new Map<Box, string>();

  const urls: Record<Host, string> = {
    h1: plainHttpUrl(`127.0.0.1:${upstreams.h1.port}`),
    h2: plainHttpUrl(`[::1]:${upstreams.h2.port}`),
  };

  const boxOf = (box: Box) => {
    const handle = boxes.get(box);

    if (handle === undefined) {
      throw new Error(`${box} was not created`);
    }

    return handle;
  };

  const curl = (host: Host, claim: Box, path = "/") =>
    `curl -s --max-time 10 -H 'X-Sandbox: ${claim}' '${urls[host]}${path.slice(1)}'`;

  return {
    create: async (box: Box) => {
      if (boxes.size === 0) {
        trace.step("start_proxy", { proxy: "Up" });
      }

      trace.step("begin_create", [box], { [`phase[${box}]`]: "Creating" });

      const handle = await provider.create({
        env: { [secretName]: secretValue },
      });

      boxes.set(box, handle);

      trace.step("create", [box], {
        [`allowed[${box}]`]: ["h1"],
        [`env[${box}]`]: [],
        [`phase[${box}]`]: "Live",
        [`secrets[${box}]`]: [["k1", "Denied"]],
      });

      trace.step("run", [box], { [`command[${box}]`]: "Running" });

      const { stdout } = await handle.process.exec(
        `env | grep -c ${secretName}=; echo "$HTTP_PROXY"`
      );

      const [secretCount, proxy] = stdout.trim().split("\n");

      expect(secretCount).toBe("0");

      proxies.set(box, proxy ?? "");

      trace.step("finish", [box], { [`command[${box}]`]: "Idle" });
    },
    destroy: async (box: Box) => {
      const count = Math.min((destroys.get(box) ?? 0) + 1, 2);

      await boxOf(box).destroy();

      destroys.set(box, count);

      trace.step("destroy", [box], {
        [`command[${box}]`]: "Idle",
        [`destroys[${box}]`]: count,
        [`phase[${box}]`]: "Destroyed",
      });
    },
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

      await expect(upstreams[host].next()).resolves.toMatchObject({
        _tag: "Received",
        path: "/hold",
      });

      trace.step("forward", [box], {
        wire: { Some: { from: box, payload: "Plain", host } },
      });

      return pending;
    },
    stopped: async () => {
      trace.step("stop_proxy", { proxy: "Stopped" });

      return await Promise.all(
        [...proxies.values()].map(
          async (proxy) => await refusesConnections(proxy)
        )
      );
    },
    trace,
  };
};

describe.skipIf(process.platform !== "darwin")(
  "sandbox lifecycle against spec/sandbox-native.spock",
  () => {
    it("drives two sandboxes on one proxy through requests, a request in flight and double destroys", async () => {
      const upstreams = {
        h1: await startUpstream("127.0.0.1", "upstream-h1"),
        h2: await startUpstream("::1", "upstream-h2"),
      };

      try {
        const run = observe(upstreams);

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

        await expect(upstreams.h1.next()).resolves.toMatchObject({
          _tag: "Closed",
          path: "/hold",
        });

        await run.destroy("b2");

        await expect(run.stopped()).resolves.toStrictEqual([true, true]);

        await expect(traceOutcome(run.trace)).resolves.toStrictEqual({
          kind: "matches",
        });
      } finally {
        await upstreams.h1.close();

        await upstreams.h2.close();
      }
    });
  }
);
