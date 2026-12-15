import * as NodeSocket from "@effect/platform-node-shared/NodeSocket";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { watchWorkspace } from "@tanstack/ai-sandbox";
import type { SandboxHandle } from "@tanstack/ai-sandbox";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { seatbeltSandbox } from "../../src/seatbelt.ts";
import { onHost } from "./seatbelt.test-utils.ts";

const onMacos = process.platform === "darwin";

const exists = async (path: string) =>
  await onHost(
    Effect.gen(function* existsOnHost() {
      const fs = yield* FileSystem.FileSystem;

      return yield* fs.exists(path);
    })
  );

const output = async (sandbox: SandboxHandle, command: string) => {
  const { stdout } = await sandbox.process.exec(command);

  return stdout;
};

const unset = (name: string) => ["${", name, "-none}"].join("");

const registry = "registry.npmjs.org";

const reachesRegistry = async () =>
  await onHost(
    NodeSocket.makeNet({
      host: registry,
      openTimeout: "3 seconds",
      port: 443,
    }).pipe(
      Effect.scoped,
      Effect.as(true),
      Effect.orElseSucceed(() => false)
    )
  );

const probeManifest = JSON.stringify({
  dependencies: { "is-number": "7.0.0" },
  name: "probe",
  version: "1.0.0",
});

describe.skipIf(!onMacos)("parity with localProcessSandbox", () => {
  let base = "";

  beforeAll(async () => {
    base = await onHost(
      Effect.gen(function* makeBase() {
        const fs = yield* FileSystem.FileSystem;

        return yield* fs.realPath(
          yield* fs.makeTempDirectory({ prefix: "seatbelt-parity-" })
        );
      })
    );
  });

  afterAll(async () => {
    await onHost(
      Effect.gen(function* removeBase() {
        const fs = yield* FileSystem.FileSystem;

        yield* fs.remove(base, { force: true, recursive: true });
      })
    );
  });

  it.for(["pnpm", "bun"])(
    "installs a dependency with %s install when the allow-list has the registry",
    async (tool, context) => {
      context.skip(
        !(await reachesRegistry()),
        `this machine cannot reach ${registry}:443`
      );

      const box = await seatbeltSandbox({
        network: { allow: [registry] },
      }).create({});

      try {
        const found = await box.process.exec(`command -v ${tool}`);

        context.skip(found.exitCode !== 0, `${tool} is not on PATH`);

        const result = await box.process.exec(
          [
            `printf %s '${probeManifest}' > package.json`,
            `${tool} install >&2`,
            "node -p 'require(\"./node_modules/is-number/package.json\").version'",
          ].join(" && ")
        );

        expect(result.stdout).toBe("7.0.0\n");
      } finally {
        await box.destroy();
      }
    }
  );

  it("puts a new workspace in baseDir and removes it on destroy()", async () => {
    const box = await seatbeltSandbox({ baseDir: `${base}/boxes` }).create({});

    const workspace = await output(box, 'printf %s "$(pwd -P)"');

    await box.destroy();

    expect(workspace.startsWith(`${base}/boxes/`)).toBeTruthy();

    await expect(exists(workspace)).resolves.toBeFalsy();
  });

  it("puts a new workspace in a baseDir behind a link that no command can change, such as /tmp", async () => {
    const temp = "/tmp";

    const box = await seatbeltSandbox({ baseDir: temp }).create({});

    try {
      const workspace = await output(box, 'printf %s "$(pwd -P)"');

      const realTemp = await onHost(
        Effect.gen(function* resolveTemp() {
          const fs = yield* FileSystem.FileSystem;

          return yield* fs.realPath(temp);
        })
      );

      expect(
        workspace.startsWith(`${realTemp}/tanstack-seatbelt-`)
      ).toBeTruthy();
    } finally {
      await box.destroy();
    }
  });

  it("refuses a baseDir that is a link in a folder a command could write", async () => {
    const linked = `${base}/linked-base`;

    await onHost(
      Effect.gen(function* linkBase() {
        const fs = yield* FileSystem.FileSystem;

        yield* fs.makeDirectory(`${base}/link-target`, { recursive: true });

        yield* fs.symlink(`${base}/link-target`, linked);
      })
    );

    await expect(
      seatbeltSandbox({ baseDir: linked }).create({})
    ).rejects.toThrow("is a link");
  });

  it("keeps a new workspace on destroy() with removeOnDestroy: false, but not its home and temp folders", async () => {
    const box = await seatbeltSandbox({
      baseDir: base,
      removeOnDestroy: false,
    }).create({});

    const folders = await output(
      box,
      'echo kept > kept.txt; pwd -P; echo "$HOME"; echo "$TMPDIR"'
    );

    const [workspace = "", home = "", temp = ""] = folders.split("\n");

    await box.destroy();

    await expect(exists(`${workspace}/kept.txt`)).resolves.toBeTruthy();

    await expect(exists(home)).resolves.toBeFalsy();

    await expect(exists(temp)).resolves.toBeFalsy();
  });

  it("keeps dir on destroy(), and removes it with removeOnDestroy: true", async () => {
    const kept = `${base}/kept-dir`;
    const removed = `${base}/removed-dir`;

    const keeper = await seatbeltSandbox({ dir: kept }).create({});

    const remover = await seatbeltSandbox({
      dir: removed,
      removeOnDestroy: true,
    }).create({});

    await keeper.destroy();

    await remover.destroy();

    await expect(exists(kept)).resolves.toBeTruthy();

    await expect(exists(removed)).resolves.toBeFalsy();
  });

  it("removes scrubEnv names from every source of variables", async () => {
    const box = await seatbeltSandbox({
      scrubEnv: ["FROM_CREATE", "FROM_SET", "FROM_CALL"],
    }).create({ env: { FROM_CREATE: "c", KEPT: "k" } });

    try {
      await box.env.set({ FROM_SET: "s" });

      const names = ["FROM_CREATE", "FROM_SET", "FROM_CALL"].map(unset);

      const result = await box.process.exec(`echo "${names.join(" ")} $KEPT"`, {
        env: { FROM_CALL: "x" },
      });

      expect(result.stdout).toBe("none none none k\n");
    } finally {
      await box.destroy();
    }
  });

  it("reports file events through fs.watch, which TanStack's watchWorkspace uses", async () => {
    const box = await seatbeltSandbox().create({});

    const events: string[] = [];

    try {
      expect(box.fs.watch).toBeDefined();

      await watchWorkspace(box, {
        onEvent: (event) => {
          events.push(`${event.type} ${event.path}`);
        },
        root: "/workspace",
      });

      await box.process.exec("mkdir -p sub && echo x > sub/new.txt");

      await expect
        .poll(() => events)
        .toContain("create /workspace/sub/new.txt");
    } finally {
      await box.destroy();
    }
  });

  it("stops fs.watch events after stop()", async () => {
    const box = await seatbeltSandbox().create({});

    const seen: string[] = [];

    try {
      const watcher = await box.fs.watch?.("/workspace", (event) => {
        seen.push(`${event.type} ${event.path}`);
      });

      await box.process.exec("echo a > a.txt");

      await expect.poll(() => seen).toContain("rename /workspace/a.txt");

      await watcher?.stop();

      const before = seen.length;

      await box.process.exec("echo b > b.txt; sleep 0.3");

      expect(seen).toHaveLength(before);
    } finally {
      await box.destroy();
    }
  });

  it("resumes and removes a sandbox by its id in a new provider, as after a host restart", async () => {
    const options = { baseDir: `${base}/restart` };

    const box = await seatbeltSandbox(options).create({});

    const resumed = await box.process
      .exec("echo before > note.txt")
      .then(async () => await seatbeltSandbox(options).resume({ id: box.id }));

    try {
      const note =
        resumed === null
          ? "not resumed"
          : await output(resumed, "cat note.txt");

      await seatbeltSandbox(options).destroy({ id: box.id });

      expect(note).toBe("before\n");

      await expect(exists(box.id)).resolves.toBeFalsy();
    } finally {
      await resumed?.destroy();

      await box.destroy();
    }
  });

  it("resumes a sandbox in the system temp folder by its id", async () => {
    const box = await seatbeltSandbox().create({});

    const resumed = await seatbeltSandbox().resume({ id: box.id });

    try {
      expect(resumed?.workspaceRoot).toBe(box.workspaceRoot);
    } finally {
      await resumed?.destroy();

      await box.destroy();
    }
  });

  it("resumes and removes only its own folders in baseDir", async () => {
    const baseDir = `${base}/owned`;
    const provider = seatbeltSandbox({ baseDir });

    const decoys = await onHost(
      Effect.gen(function* makeDecoys() {
        const fs = yield* FileSystem.FileSystem;
        const elsewhere = `${base}/elsewhere/tanstack-seatbelt-AbC123`;
        const foreign = `${baseDir}/keep-me`;
        const linked = `${baseDir}/tanstack-seatbelt-Link01`;

        yield* fs.makeDirectory(elsewhere, { recursive: true });

        yield* fs.makeDirectory(foreign, { recursive: true });

        yield* fs.symlink(foreign, linked);

        return [
          elsewhere,
          foreign,
          linked,
          `${baseDir}/tanstack-seatbelt-AbC123/../keep-me`,
          "tanstack-seatbelt-AbC123",
        ];
      })
    );

    const resumed = await Promise.all(
      decoys.map(async (id) => await provider.resume({ id }))
    );

    await Promise.all(
      decoys.map(async (id) => {
        await provider.destroy({ id });
      })
    );

    expect(resumed).toStrictEqual(decoys.map(() => null));

    await expect(
      Promise.all(decoys.slice(0, 3).map(exists))
    ).resolves.toStrictEqual([true, true, true]);
  });

  it("resumes a sandbox with keychain: true without following a link that a command planted in its home", async () => {
    const options = {
      baseDir: `${base}/keychain`,
      keychain: true,
      removeOnDestroy: false,
    };

    const victim = `${base}/keychain-victim`;

    await onHost(
      Effect.gen(function* makeVictim() {
        const fs = yield* FileSystem.FileSystem;

        yield* fs.makeDirectory(victim, { recursive: true });
      })
    );

    const box = await seatbeltSandbox(options).create({});

    await box.process.exec(
      `rm -rf "$HOME/Library" && ln -s '${victim}' "$HOME/Library"`
    );

    const resumed = await seatbeltSandbox(options)
      .resume({ id: box.id })
      .catch(() => null);

    const linked = await exists(`${victim}/Keychains`);

    await resumed?.destroy();

    await box.destroy();

    expect(linked).toBeFalsy();
  });

  it("maps a path in the sandbox home onto that home", async () => {
    const box = await seatbeltSandbox().create({});

    try {
      const home = await output(box, 'printf %s "$HOME"');

      await box.fs.write(`${home}/note.txt`, "from the host");

      await expect(output(box, 'cat "$HOME/note.txt"')).resolves.toBe(
        "from the host"
      );
    } finally {
      await box.destroy();
    }
  });
});
