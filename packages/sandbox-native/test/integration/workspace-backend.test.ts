import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import {
  captureSandboxCheckpoint,
  InMemorySandboxCheckpointStore,
  resolveHarnessCwd,
} from "@tanstack/ai-sandbox";
import type { SandboxHandle } from "@tanstack/ai-sandbox";
import { sandboxWorkspaceBackend } from "@tanstack/ai-sandbox/harness";

import { seatbeltSandbox } from "../../src/seatbelt.ts";

const onMacos = process.platform === "darwin";

const rootOf = (handle: SandboxHandle) => handle.workspaceRoot ?? "/workspace";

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

  it("reads and writes a file whose name starts with two dots, and refuses a path above the workspace", async () => {
    await box.fs.write("..env", "KEY=value");

    await expect(box.fs.read("..env")).resolves.toBe("KEY=value");

    await expect(box.fs.read("sub/..hidden/../a.txt")).resolves.toBe("12345");

    await expect(box.fs.read("../x")).rejects.toThrow(/outside/u);

    await expect(box.fs.write("sub/../../x", "x")).rejects.toThrow(/outside/u);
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

  it("maps a path in the real workspace onto itself, as handle.workspaceRoot gives it", async () => {
    await box.fs.write(`${box.workspaceRoot}/c.txt`, "at the root");

    const [read, cwd, subCwd] = await Promise.all([
      box.process.exec("cat c.txt"),
      box.process.exec("pwd -P", { cwd: resolveHarnessCwd(box) }),
      box.process.exec("pwd -P", {
        cwd: resolveHarnessCwd(box, "/workspace/sub"),
      }),
    ]);

    expect([read.stdout, cwd.stdout, subCwd.stdout]).toStrictEqual([
      "at the root",
      `${box.workspaceRoot}\n`,
      `${box.workspaceRoot}/sub\n`,
    ]);
  });

  it("captures a checkpoint at handle.workspaceRoot with TanStack's checkpoint helper", async () => {
    const blobs = {
      get: async () => await Promise.resolve(null),
      head: async () => await Promise.resolve(null),
      put: async () => {
        await Promise.resolve();
      },
    };

    const source = await seatbeltSandbox().create({});

    try {
      await source.process.exec(
        "mkdir sub; echo a > sub/a.txt; ln -s sub/a.txt link"
      );

      const checkpoint = await captureSandboxCheckpoint({
        blobs,
        checkpoints: new InMemorySandboxCheckpointStore(),
        handle: source,
        threadId: "thread",
        workspaceRoot: rootOf(source),
      });

      expect(
        checkpoint.files.map(({ kind, path }) => `${kind} ${path}`).toSorted()
      ).toStrictEqual(["file sub/a.txt", "symlink link"]);
    } finally {
      await source.destroy();
    }
  });
});
