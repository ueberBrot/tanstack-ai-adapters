import { beforeAll, describe, expect, it } from "@effect/vitest";
import { chat, toolDefinition } from "@tanstack/ai";
import { claudeCodeText } from "@tanstack/ai-claude-code";
import { codexText } from "@tanstack/ai-codex";
import {
  defineSandbox,
  SandboxCapability,
  withSandbox,
} from "@tanstack/ai-sandbox";
import * as Config from "effect/Config";
import { uuidV4Unsafe } from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import {
  isLinux,
  isSupported,
  native,
  nativeSandbox,
} from "../platform.test-utils.ts";
import { onHost } from "../sandbox.test-utils.ts";

const claudeToken = Effect.runSync(
  Config.option(Config.String("CLAUDE_CODE_OAUTH_TOKEN"))
);

const harnesses = [
  {
    adapter: claudeCodeText("claude-sonnet-5-5", {
      authMode: "host",
      env: Option.match(claudeToken, {
        onNone: () => ({}),
        onSome: (token) => ({ CLAUDE_CODE_OAUTH_TOKEN: token }),
      }),
    }),
    allow: ["api.anthropic.com"],
    cli: "Claude Code",
    keychain: Option.isNone(claudeToken),
  },
  {
    adapter: codexText("gpt-6.2-sol", {
      authMode: "host",
      sandboxMode: "danger-full-access",
    }),
    allow: ["chatgpt.com", "auth.openai.com", "api.openai.com"],
    cli: "Codex",
    keychain: false,
  },
];

describe.each(harnesses)("$cli", ({ adapter }) => {
  it("accepts the installed sandbox capability", () => {
    expect(adapter.requires).toContain(SandboxCapability);
  });
});

const live = Effect.runSync(Config.String("LIVE").pipe(Config.withDefault("")));

describe.skipIf(live !== "1" || !isSupported).each(harnesses)(
  "$cli in a Seatbelt sandbox",
  ({ adapter, allow, keychain }) => {
    const marker = uuidV4Unsafe();

    const markerTool = toolDefinition({
      description: "Returns the marker to write.",
      inputSchema: { properties: {}, type: "object" },
      name: "get_marker",
    }).server(() => marker);

    const task = `Call the get_marker tool. Then run exactly this shell command in the current folder, with MARKER replaced by the marker it returned: printf MARKER > marker.txt
Then reply with the output of: cat marker.txt`;

    let workspace = "";
    let answer = "";
    let written = "";

    beforeAll(
      Effect.fnUntraced(function* setUp() {
        workspace = yield* onHost(
          Effect.gen(function* makeWorkspace() {
            const fs = yield* FileSystem.FileSystem;

            return yield* fs.realPath(
              yield* fs.makeTempDirectory({ prefix: "seatbelt-live-" })
            );
          })
        );

        yield* Effect.addFinalizer(() =>
          onHost(
            Effect.gen(function* removeWorkspace() {
              const fs = yield* FileSystem.FileSystem;

              yield* fs.remove(workspace, { force: true, recursive: true });
            })
          ).pipe(Effect.orDie)
        );

        const options = {
          network: { allow },
          passEnv: ["USER"],
          dir: workspace,
        };

        const sandbox = defineSandbox({
          fileEvents: false,
          id: "seatbelt-live",
          lifecycle: {
            destroyOnComplete: true,
            reuse: "none",
            snapshot: "none",
          },
          provider: nativeSandbox(isLinux ? options : { ...options, keychain }),
          workspace: { source: { type: "none" } },
        });

        const result = yield* Effect.promise(
          async () =>
            await chat({
              adapter,
              messages: [{ content: task, role: "user" }],
              middleware: [withSandbox(sandbox), native.bridge],
              stream: false,
              threadId: uuidV4Unsafe(),
              tools: [markerTool],
            })
        );

        answer = result.text;

        written = yield* onHost(
          Effect.gen(function* readMarker() {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;

            return yield* fs.readFileString(path.join(workspace, "marker.txt"));
          })
        );
      }),
      180_000
    );

    it("gets the marker from a host tool, writes it into the workspace and answers", () => {
      expect(written).toBe(marker);
      expect(answer).toContain(marker);
    });
  }
);
