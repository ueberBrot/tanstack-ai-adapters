import { describe, expect, it } from "@effect/vitest";
import { CapabilityRegistry } from "@tanstack/ai";
import { provideSandbox } from "@tanstack/ai-sandbox";

import { reservedPorts } from "../../../src/net/reservedPorts.ts";
import { Networks } from "../../../src/platform/network.ts";
import {
  acceptBridges,
  runBridgeProvisioner,
} from "../../../src/sandbox/bridges.ts";
import { isSupported, nativeSandbox } from "../../platform.test-utils.ts";

const options = { provider: "seatbelt", threadId: "bridges" };

const listeners = () =>
  process
    .getActiveResourcesInfo()
    .filter((resource) => resource === "TCPServerWrap").length;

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
