import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import type { SandboxHandle } from "@tanstack/ai-sandbox";
import { sandboxWorkspaceBackend } from "@tanstack/ai-sandbox/harness";

import { seatbeltSandbox } from "../../src/seatbelt.ts";

const onMacos = process.platform === "darwin";

describe.skipIf(!onMacos)("TanStack's workspace backend over a sandbox", () => {
  let box: SandboxHandle;

  beforeAll(async () => {
    box = await seatbeltSandbox().create({});

    await box.process.exec(
      "mkdir -p sub; printf 12345 > sub/a.txt; ln -s sub/a.txt link; ln -s missing dangling"
    );
  });

  afterAll(async () => {
    await box.destroy();
  });

  it("reports files, folders, links and missing paths through fs.lstat", async () => {
    const lstat = box.fs.lstat?.bind(box.fs);

    expect(lstat).toBeDefined();

    const results = await Promise.all(
      ["sub/a.txt", "sub", "link", "missing"].map(
        async (path) => await lstat?.(path)
      )
    );

    expect(results.map((info) => info?.type)).toStrictEqual([
      "file",
      "dir",
      "symlink",
      undefined,
    ]);

    expect(results[0]).toMatchObject({ size: 5, type: "file" });
  });

  it("gives stat and realpath of files and links", async () => {
    const backend = sandboxWorkspaceBackend(box);

    await expect(
      Promise.all([
        backend.stat("/workspace/sub/a.txt"),
        backend.stat("/workspace/sub"),
        backend.stat("/workspace/link"),
        backend.stat("/workspace/dangling"),
        backend.realpath("/workspace/link"),
      ])
    ).resolves.toStrictEqual([
      { mtimeMs: 0, size: 5, type: "file" },
      { mtimeMs: 0, size: 0, type: "dir" },
      { mtimeMs: 0, size: 5, type: "file" },
      undefined,
      "/workspace/sub/a.txt",
    ]);
  });
});
