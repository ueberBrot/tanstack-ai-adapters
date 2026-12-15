import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Result from "effect/Result";

import { decodeOptions } from "../../src/options.ts";
import { ProxyService, startRuntime } from "../../src/sandbox/runtime.ts";
import { makeSandbox } from "../../src/sandbox/sandbox.ts";
import { onHost } from "./seatbelt.test-utils.ts";

const onMacos = process.platform === "darwin";

describe.skipIf(!onMacos)("the baseDir that create() pinned", () => {
  it("refuses a sandbox folder that a link swapped in after the check led out of baseDir, and removes that folder", async () => {
    const { linked, target } = await onHost(
      Effect.gen(function* linkAfterCheck() {
        const fs = yield* FileSystem.FileSystem;

        const root = yield* fs.realPath(
          yield* fs.makeTempDirectory({ prefix: "seatbelt-base-" })
        );

        yield* fs.makeDirectory(`${root}/target`);

        yield* fs.symlink(`${root}/target`, `${root}/base`);

        return { linked: `${root}/base`, target: `${root}/target` };
      })
    );

    const { run } = startRuntime();
    const config = Result.getOrThrow(decodeOptions({}));

    const outcome = await run(
      Effect.gen(function* makeInLinkedBase() {
        const proxy = yield* ProxyService;

        return yield* makeSandbox(config, proxy, {
          _tag: "New",
          access: {
            network: false,
            workspaceRoot: "/workspace",
            writeWorkspace: true,
          },
          base: () => Effect.succeed(linked),
        });
      }).pipe(
        Effect.as("made"),
        Effect.catchTag("BaseFolderMoved", () => Effect.succeed("refused"))
      )
    );

    const left = await onHost(
      Effect.gen(function* listTarget() {
        const fs = yield* FileSystem.FileSystem;

        return yield* fs.readDirectory(target);
      })
    );

    expect({ left, outcome }).toStrictEqual({
      left: [],
      outcome: "refused",
    });
  });
});
