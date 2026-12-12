import { describe, expect, it } from "@effect/vitest";
import { chat } from "@tanstack/ai";
import { defineSandbox, getSandbox, withSandbox } from "@tanstack/ai-sandbox";
import type { SandboxHandle } from "@tanstack/ai-sandbox";
import { fakeText } from "@tanstack/ai/testing";
import { uuidV4Unsafe } from "effect/crypto/SecureRandom";

import { seatbeltSandbox } from "../../src/seatbelt.ts";

const onMacos = process.platform === "darwin";

const isLive = async (sandbox: SandboxHandle) => {
  try {
    await sandbox.process.exec("true");

    return true;
  } catch {
    return false;
  }
};

describe.skipIf(!onMacos)("the id that create() takes", () => {
  it("keeps one live sandbox per id when two create() calls race", async () => {
    const provider = seatbeltSandbox();

    const boxes = await Promise.all([
      provider.create({ id: "shared" }),
      provider.create({ id: "shared" }),
    ]);

    const liveBefore = await Promise.all(boxes.map(isLive));

    await Promise.all(
      boxes.map(async ({ id }) => {
        await provider.destroy({ id });
      })
    );

    const liveAfter = await Promise.all(boxes.map(isLive));

    expect(liveBefore).toStrictEqual([false, true]);
    expect(liveAfter).toStrictEqual([false, false]);
  });

  it("replaces the stale sandbox when TanStack creates one for a record older than snapshotMaxAge", async () => {
    const provider = seatbeltSandbox();
    const seen: SandboxHandle[] = [];
    const adapter = fakeText();

    const useSandbox: Parameters<
      typeof adapter.setResponses
    >[0][number] = async ({ request: { capabilities } }) => {
      if (capabilities === undefined) {
        return { error: "chat() gave the adapter no capabilities" };
      }

      const sandbox = getSandbox(capabilities);

      seen.push(sandbox);

      const { stdout } = await sandbox.process.exec("echo ran");

      return { text: stdout };
    };

    adapter.setResponses([useSandbox, useSandbox]);

    const sandbox = withSandbox(
      defineSandbox({
        fileEvents: false,
        id: "seatbelt-stale",
        lifecycle: { snapshot: "none", snapshotMaxAge: "0m" },
        workspace: { source: { type: "none" } },
        provider,
      })
    );

    const threadId = uuidV4Unsafe();

    const runOnce = async () =>
      await chat({
        messages: [{ content: "Run a command.", role: "user" }],
        middleware: [sandbox],
        stream: false,
        adapter,
        threadId,
      });

    const first = await runOnce();

    const second = await runOnce();

    const live = await Promise.all(seen.map(isLive));

    await Promise.all(
      seen.map(async (box) => {
        await box.destroy();
      })
    );

    expect([first.text, second.text]).toStrictEqual(["ran\n", "ran\n"]);
    expect(seen).toHaveLength(2);
    expect(live).toStrictEqual([false, true]);
  });
});
