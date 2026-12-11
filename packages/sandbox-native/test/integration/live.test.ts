import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { chat } from "@tanstack/ai";
import { claudeCodeText } from "@tanstack/ai-claude-code";
import { defineSandbox, withSandbox } from "@tanstack/ai-sandbox";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { seatbeltSandbox } from "../../src/seatbelt.ts";
import { onHost } from "./seatbelt.test-utils.ts";

const marker = crypto.randomUUID();

const task = `Use your Bash tool to run exactly this command in the current folder: printf ${marker} > marker.txt
Then reply with the output of: cat marker.txt`;

describe.skipIf(process.env["LIVE"] !== "1" || process.platform !== "darwin")(
  "Claude Code in a Seatbelt sandbox",
  () => {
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
          filesystem: { allowWrite: ["~/.claude", "~/.claude.json"] },
          network: { allow: ["api.anthropic.com"] },
          passEnv: ["USER"],
          dir: workspace,
        }),
        workspace: { source: { type: "none" } },
      });

      const result = await chat({
        adapter: claudeCodeText("claude-sonnet-5-5", { authMode: "host" }),
        messages: [{ content: task, role: "user" }],
        middleware: [withSandbox(sandbox)],
        stream: false,
        threadId: crypto.randomUUID(),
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
