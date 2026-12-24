import { describe, expect, it } from "@effect/vitest";
import { CapabilityRegistry } from "@tanstack/ai";
import {
  nodeHttpBridgeProvisioner,
  provideSandbox,
} from "@tanstack/ai-sandbox";
import type { ProvisionedBridge } from "@tanstack/ai-sandbox";
import { createTrace } from "vitest-spock";
import { runSpockTrace } from "vitest-spock/node";

import {
  publishedPorts,
  reservedPorts,
} from "../../../src/net/reservedPorts.ts";
import { Networks } from "../../../src/platform/network.ts";
import {
  acceptBridges,
  runBridgeProvisioner,
} from "../../../src/sandbox/bridges.ts";
import { isSupported, nativeSandbox } from "../../platform.test-utils.ts";
import { plainHttpUrl } from "../../sandbox.test-utils.ts";

const options = { provider: "seatbelt", threadId: "bridges" };

const listeners = () =>
  process
    .getActiveResourcesInfo()
    .filter((resource) => resource === "TCPServerWrap").length;

const portOf = ({ url }: ProvisionedBridge) => Number(new URL(url).port);

const namesOf = (ports: readonly number[]) =>
  ports.map((_, index) => `p${index + 1}`);

const inRunBeside = async (
  published: number,
  check: (found: {
    readonly opened: readonly number[];
    readonly ports: ReadonlySet<number>;
    readonly provision: () => Promise<ProvisionedBridge>;
    readonly trace: ReturnType<typeof createTrace>;
  }) => Promise<void>
) => {
  const sandbox = await nativeSandbox().create({});

  const opened: number[] = [];
  const trace = createTrace({ open: [], published: [], search: "Opening" });

  try {
    const run = { capabilities: new CapabilityRegistry() };
    const ports = new Set<number>();

    provideSandbox(run, sandbox);

    acceptBridges(sandbox, {
      blockedListeners: new Set(),
      bridgePorts: ports,
      network: Networks.Offline(),
      reportBlocked: false,
    });

    const provisioner = runBridgeProvisioner(run, {
      provision: async (tools, settings) => {
        const bridge = await nodeHttpBridgeProvisioner.provision(
          tools,
          settings
        );

        const count = opened.push(portOf(bridge));

        trace.step("provision", [`p${count}`], { open: namesOf(opened) });

        if (count <= published) {
          publishedPorts.add(portOf(bridge));

          trace.step("publish", [`p${count}`], { published: namesOf(opened) });
        }

        return bridge;
      },
    });

    await check({
      provision: async () => await provisioner.provision([], options),
      opened,
      ports,
      trace,
    });
  } finally {
    for (const port of opened) {
      publishedPorts.delete(port);
    }

    await sandbox.destroy();
  }
};

const listensOn = async (port: number) => {
  try {
    await fetch(plainHttpUrl(`127.0.0.1:${port}`));

    return true;
  } catch {
    return false;
  }
};

describe("the tool bridge of a run", () => {
  it.skipIf(!isSupported)(
    "keeps the port of a later bridge open when an earlier bridge on it closes a second time",
    async () => {
      const sandbox = await nativeSandbox().create({});

      try {
        const run = { capabilities: new CapabilityRegistry() };
        const ports = new Set<number>();

        provideSandbox(run, sandbox);

        acceptBridges(sandbox, {
          blockedListeners: new Set(),
          bridgePorts: ports,
          network: Networks.Offline(),
          reportBlocked: false,
        });

        const bridge = await runBridgeProvisioner(run).provision([], options);

        const port = Number(new URL(bridge.url).port);

        const opened = [ports.has(port), reservedPorts.has(port)];

        await bridge.close();

        const closed = [ports.has(port), reservedPorts.has(port)];

        ports.add(port);

        reservedPorts.add(port);

        await bridge.close();

        const reused = [ports.has(port), reservedPorts.delete(port)];

        expect({ closed, opened, reused }).toStrictEqual({
          closed: [false, false],
          opened: [true, true],
          reused: [true, true],
        });
      } finally {
        await sandbox.destroy();
      }
    }
  );

  it.skipIf(!isSupported)(
    "takes no port that a sandbox published, and closes the bridges on such ports",
    async () => {
      expect.assertions(2);

      await inRunBeside(3, async ({ opened, ports, provision, trace }) => {
        const bridge = await provision();

        const found = {
          different: new Set(opened).size,
          listening: await Promise.all(opened.map(listensOn)),
          open: [...ports],
          reserved: opened.map((other) => reservedPorts.has(other)),
        };

        await bridge.close();

        expect(found).toStrictEqual({
          different: 4,
          listening: [false, false, false, true],
          open: [portOf(bridge)],
          reserved: [false, false, false, true],
        });

        trace.step("reserve", [], { search: { Found: "p4" } });

        trace.step("close_others", [], { open: ["p4"] });

        const { outcome } = await runSpockTrace(
          {
            model: "bridge_trace",
            ndjson: trace.toNdjson(),
            spec: "spec/sandbox_native/bridge_port.spock",
          },
          { rootDir: new URL("../../../../..", import.meta.url).pathname }
        );

        expect(outcome).toStrictEqual({ kind: "matches" });
      });
    }
  );

  it.skipIf(!isSupported)(
    "says why it does not open when the system gives it only published ports, and leaves no listener",
    async () => {
      expect.assertions(3);

      await inRunBeside(Infinity, async ({ opened, ports, provision }) => {
        await expect(provision()).rejects.toThrow(
          /10 ports, and each one is in publishPorts/u
        );

        expect(new Set(opened).size).toBe(10);

        expect({
          listening: await Promise.all(opened.map(listensOn)),
          open: [...ports],
        }).toStrictEqual({ listening: opened.map(() => false), open: [] });
      });
    }
  );

  it("starts no listener for a run without a sandbox", async () => {
    const before = listeners();

    await expect(
      runBridgeProvisioner({
        capabilities: new CapabilityRegistry(),
      }).provision([], options)
    ).rejects.toThrow(/sandbox/u);

    expect(listeners()).toBe(before);
  });
});
