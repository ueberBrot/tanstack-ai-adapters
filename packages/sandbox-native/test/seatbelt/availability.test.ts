import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import { SharedProxy } from "../../src/net/sharedProxy.ts";
import { startRuntime } from "../../src/sandbox/runtime.ts";
import { makeSandbox } from "../../src/sandbox/sandbox.ts";
import {
  NativeSandboxUnavailableError,
  seatbeltSandbox,
} from "../../src/Seatbelt.ts";
import { decodeOptions } from "../../src/seatbelt/options.ts";
import * as SeatbeltPlatform from "../../src/seatbelt/platform.ts";

const realPlatform = process.platform;

const pretendPlatform = (platform: string) => {
  Object.defineProperty(process, "platform", { value: platform });
};

const call = () => seatbeltSandbox();

describe("the host check", () => {
  afterEach(() => {
    pretendPlatform(realPlatform);
  });

  it.each([
    { hint: "bubblewrapSandbox()", platform: "linux" },
    { hint: "win32", platform: "win32" },
  ])("throws on $platform and names $hint", ({ hint, platform }) => {
    pretendPlatform(platform);

    expect(call).toThrow(NativeSandboxUnavailableError);
    expect(call).toThrow(hint);

    expect(call).toThrow(
      expect.objectContaining({ reason: "unsupported-platform" })
    );
  });

  it("rejects create() when the host has no sandbox-exec", async () => {
    const refused = await startRuntime(SeatbeltPlatform.layer).run(
      Effect.gen(function* createWithoutSandboxExec() {
        const fs = yield* FileSystem.FileSystem;

        return yield* makeSandbox(
          Result.getOrThrow(decodeOptions({})),
          yield* SharedProxy,
          {
            _tag: "New",
            access: {
              adapter: Option.none(),
              network: false,
              workspaceRoot: "/workspace",
              writeWorkspace: true,
            },
            base: () => Effect.die("made a folder"),
          }
        ).pipe(
          Effect.provide(
            SeatbeltPlatform.layer.pipe(
              Layer.provide(
                Layer.succeed(FileSystem.FileSystem, {
                  ...fs,
                  access: (_path, options) => fs.access("/missing", options),
                })
              )
            ),
            { local: true }
          ),
          Effect.flip
        );
      })
    );

    expect(refused).toMatchObject({ reason: "missing-sandbox-exec" });
  });
});
