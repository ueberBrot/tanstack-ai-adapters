import { describe, expect, it, vi } from "@effect/vitest";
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

  it("keeps the sandbox of an id when a create() with that id aborts before or while it waits", async () => {
    const provider = seatbeltSandbox();

    const kept = await provider.create({ id: "kept" });

    const waiting = new AbortController();

    const aborted = [
      provider.create({ id: "kept", signal: AbortSignal.abort() }),
      provider.create({ id: "kept", signal: waiting.signal }),
    ];

    waiting.abort();

    const outcomes = await Promise.allSettled(aborted);

    const liveAfterAborts = await isLive(kept);

    const replacement = await provider.create({ id: "kept" });

    const liveAfterReplace = await isLive(kept);

    await replacement.destroy();

    expect(outcomes.map(({ status }) => status)).toStrictEqual([
      "rejected",
      "rejected",
    ]);

    expect([liveAfterAborts, liveAfterReplace]).toStrictEqual([true, false]);
  });

  it("removes the abort listener of spawn() once the process exits", async () => {
    const box = await seatbeltSandbox().create({});

    const { signal } = new AbortController();
    const added = vi.spyOn(signal, "addEventListener");
    const removed = vi.spyOn(signal, "removeEventListener");

    try {
      await Promise.all(
        Array.from({ length: 4 }, async () => {
          const child = await box.process.spawn("true", { signal });

          await child.wait();
        })
      );

      const listening = () => {
        const gone = new Set(
          removed.mock.calls.map(([, listener]) => listener)
        );

        return added.mock.calls.filter(([, listener]) => !gone.has(listener));
      };

      expect(added.mock.calls.length).toBeGreaterThanOrEqual(4);

      await expect.poll(listening).toStrictEqual([]);
    } finally {
      await box.destroy();
    }
  });
});
