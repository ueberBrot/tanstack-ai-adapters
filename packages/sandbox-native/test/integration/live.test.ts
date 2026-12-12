import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { chat } from "@tanstack/ai";
import { claudeCodeText } from "@tanstack/ai-claude-code";
import { codexText } from "@tanstack/ai-codex";
import { defineSandbox, withSandbox } from "@tanstack/ai-sandbox";
import * as Config from "effect/Config";
import { uuidV4Unsafe } from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { seatbeltSandbox } from "../../src/seatbelt.ts";
import { onHost } from "./seatbelt.test-utils.ts";

const harnesses = [
  {
    adapter: claudeCodeText("claude-sonnet-5-5", { authMode: "host" }),
    allow: ["api.anthropic.com"],
    cli: "Claude Code",
  },
  {
    adapter: codexText("gpt-6.2-sol", {
      authMode: "host",
      sandboxMode: "danger-full-access",
    }),
    allow: ["chatgpt.com", "auth.openai.com", "api.openai.com"],
    cli: "Codex",
  },
];

const live = Effect.runSync(Config.String("LIVE").pipe(Config.withDefault("")));

describe.skipIf(live !== "1" || process.platform !== "darwin").each(harnesses)(
  "$cli in a Seatbelt sandbox",
  ({ adapter, allow }) => {
    const marker = uuidV4Unsafe();

    const task = `Run exactly this shell command in the current folder: printf ${marker} > marker.txt
Then reply with the output of: cat marker.txt`;

    let workspace = "";
    let answer = "";
    let written = "";

    beforeAll(async () => {
      workspace = await onHost(
        Effect.gen(function* makeWorkspace() {
          const fs = yield* FileSystem.FileSystem;

          return yield* fs.realPath(
            yield* fs.makeTempDirectory({ prefix: "seatbelt-live-" })
          );
        })
      );

      const sandbox = defineSandbox({
        fileEvents: false,
        id: "seatbelt-live",
        lifecycle: { destroyOnComplete: true, reuse: "none", snapshot: "none" },
        provider: seatbeltSandbox({
          network: { allow },
          passEnv: ["USER"],
          dir: workspace,
        }),
        workspace: { source: { type: "none" } },
      });

      const result = await chat({
        adapter,
        messages: [{ content: task, role: "user" }],
        middleware: [withSandbox(sandbox)],
        stream: false,
        threadId: uuidV4Unsafe(),
      });

      answer = result.text;

      written = await onHost(
        Effect.gen(function* readMarker() {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;

          return yield* fs.readFileString(path.join(workspace, "marker.txt"));
        })
      );
    }, 180_000);

    afterAll(async () => {
      await onHost(
        Effect.gen(function* removeWorkspace() {
          const fs = yield* FileSystem.FileSystem;

          yield* fs.remove(workspace, { force: true, recursive: true });
        })
      );
    });

    it("runs a command that writes into the workspace and answers", () => {
      expect(written).toBe(marker);
      expect(answer).toContain(marker);
    });
  }
);
