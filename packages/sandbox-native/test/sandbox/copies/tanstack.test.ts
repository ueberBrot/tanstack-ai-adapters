import { describe, expect, it } from "@effect/vitest";
import { chat } from "@tanstack/ai";
import {
  defineSandbox,
  getSandbox,
  InMemorySandboxInstanceStore,
  withSandbox,
} from "@tanstack/ai-sandbox";
import type { SnapshotStrategy } from "@tanstack/ai-sandbox";
import { fakeText } from "@tanstack/ai/testing";
import { uuidV4Unsafe } from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";

import { isSupported, nativeSandbox } from "../../platform.test-utils.ts";
import { createWorld, foldersIn, rejection } from "./copies.test-utils.ts";

const createThread = (base: string, snapshot?: SnapshotStrategy) => {
  const store = new InMemorySandboxInstanceStore();
  const context = { runId: "outside", threadId: uuidV4Unsafe(), store };

  return () => {
    const provider = nativeSandbox({ baseDir: base, snapshots: true });

    const definition = defineSandbox({
      fileEvents: false,
      id: "copies",
      workspace: { setup: ["echo setup >> ran"], source: { type: "none" } },
      provider,
      ...(snapshot !== undefined && { lifecycle: { snapshot } }),
    });

    const recorded = async () => await store.get(definition.key(context));

    return {
      ask: async (command: string) => {
        const adapter = fakeText();

        adapter.setResponses([
          async ({ request: { capabilities } }) => {
            if (capabilities === undefined) {
              return { error: "chat() gave the adapter no capabilities" };
            }

            const { stdout } =
              await getSandbox(capabilities).process.exec(command);

            return { text: stdout };
          },
        ]);

        const { text } = await chat({
          messages: [{ content: "Run a command.", role: "user" }],
          middleware: [withSandbox(definition, { instances: store })],
          stream: false,
          threadId: context.threadId,
          adapter,
        });

        return text;
      },
      destroy: async () => {
        await definition.destroy(context);
      },
      loseSandbox: async () => {
        const { providerSandboxId: id = "" } = (await recorded()) ?? {};

        await provider.destroy({ id });
      },
      loseSnapshot: async () => {
        const { latestSnapshotId: snapshotId = "" } = (await recorded()) ?? {};

        await provider.deleteSnapshot?.({ snapshotId });
      },
    };
  };
};

describe.skipIf(!isSupported)("defineSandbox() with snapshots: true", () => {
  it.live(
    "makes a snapshot after the setup, and restores it in a new process when the sandbox is lost",
    Effect.fnUntraced(function* restoresAfterSetup() {
      const { base } = yield* createWorld;
      const startProcess = createThread(base);
      const first = startProcess();

      const [created, resumed] = yield* Effect.promise(async () => [
        await first.ask("echo one >> ran; cat ran"),
        await first.ask("echo two >> ran; cat ran"),
      ]);

      expect([created, resumed]).toStrictEqual([
        "setup\none\n",
        "setup\none\ntwo\n",
      ]);

      expect(yield* foldersIn(base)).toHaveLength(2);

      yield* Effect.promise(first.loseSandbox);

      const second = startProcess();

      const restored = yield* Effect.promise(async () => [
        await second.ask("echo three >> ran; cat ran"),
        await second.ask("cat ran"),
      ]);

      expect(restored).toStrictEqual(["setup\nthree\n", "setup\nthree\n"]);
      expect(yield* foldersIn(base)).toHaveLength(2);

      yield* Effect.promise(second.destroy);

      expect(yield* foldersIn(base)).toStrictEqual([]);
    })
  );

  it.live(
    "keeps only the snapshot of the last run with after-run, and restores it",
    Effect.fnUntraced(function* restoresAfterRun() {
      const { base } = yield* createWorld;
      const thread = createThread(base, "after-run")();

      yield* Effect.promise(async () => {
        await thread.ask("echo one >> ran");

        await thread.ask("echo two >> ran");
      });

      expect(yield* foldersIn(base)).toHaveLength(2);

      yield* Effect.promise(thread.loseSandbox);

      expect(
        yield* Effect.promise(async () => await thread.ask("cat ran"))
      ).toBe("setup\none\ntwo\n");

      expect(yield* foldersIn(base)).toHaveLength(2);

      yield* Effect.promise(thread.destroy);

      expect(yield* foldersIn(base)).toStrictEqual([]);
    })
  );

  it.live(
    "fails a run whose sandbox and snapshot are both lost, until destroy() of the definition",
    Effect.fnUntraced(function* recoversThroughDestroy() {
      const { base } = yield* createWorld;
      const thread = createThread(base)();

      yield* Effect.promise(async () => {
        await thread.ask("echo one >> ran");

        await thread.loseSandbox();

        await thread.loseSnapshot();
      });

      expect(
        yield* rejection(async () => await thread.ask("cat ran"))
      ).toContain("call destroy({ threadId, runId }) of your defineSandbox()");

      yield* Effect.promise(thread.destroy);

      expect(
        yield* Effect.promise(async () => await thread.ask("cat ran"))
      ).toBe("setup\n");

      yield* Effect.promise(thread.destroy);
    })
  );
});
