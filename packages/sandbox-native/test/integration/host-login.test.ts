import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import type { SandboxHandle } from "@tanstack/ai-sandbox";
import { mountHostLogin } from "@tanstack/ai-sandbox/host-login";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { seatbeltSandbox } from "../../src/seatbelt.ts";
import { onHost } from "./seatbelt.test-utils.ts";

const onMacos = process.platform === "darwin";

const hostLogin = '{"tokens":"host"}';

const refreshedLogin = '{"tokens":"refreshed"}';

const fakeHome = onHost(
  Effect.gen(function* makeFakeHome() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const home = yield* fs.realPath(
      yield* fs.makeTempDirectory({ prefix: "seatbelt-fake-home-" })
    );

    const authFile = path.join(home, ".codex", "auth.json");

    yield* fs.makeDirectory(path.dirname(authFile));

    yield* fs.writeFileString(authFile, hostLogin);

    return { authFile, home };
  })
);

const readHostFile = async (file: string) =>
  await onHost(
    Effect.gen(function* read() {
      const fs = yield* FileSystem.FileSystem;

      return (yield* fs.exists(file)) ? yield* fs.readFileString(file) : "";
    })
  );

describe.skipIf(!onMacos)("a host login lent to a Seatbelt sandbox", () => {
  let host: Awaited<typeof fakeHome>;
  let sandbox: SandboxHandle;

  beforeAll(async () => {
    host = await fakeHome;

    sandbox = await seatbeltSandbox().create({});
  });

  afterAll(async () => {
    await sandbox.destroy();

    await onHost(
      Effect.gen(function* removeFakeHome() {
        const fs = yield* FileSystem.FileSystem;

        yield* fs.remove(host.home, { recursive: true });
      })
    );
  });

  it("lands in the sandbox's own home, comes back refreshed, and leaves the host file in place", async () => {
    const login = await mountHostLogin(sandbox, {
      connectCommand: "/connect:codex",
      hostPath: host.authFile,
      label: "Codex",
      sandboxHomePath: ".codex/auth.json",
    });

    const inside = await sandbox.process.exec(
      `printf %s "$HOME"; echo; cat "$HOME/.codex/auth.json"; echo; printf %s '${refreshedLogin}' > "$HOME/.codex/auth.json" && echo refreshed`
    );

    const [sandboxHome] = inside.stdout.split("\n");

    const inWorkspace = await sandbox.process.exec(
      "find . -name auth.json -print"
    );

    await login.release();

    const leftInSandbox = await sandbox.process.exec('ls -A "$HOME/.codex"');

    expect(sandboxHome).not.toBe(host.home);
    expect(inside.stdout).toBe(`${sandboxHome}\n${hostLogin}\nrefreshed\n`);
    expect(inWorkspace.stdout).toBe("");
    expect(leftInSandbox.stdout).toBe("");

    await expect(readHostFile(host.authFile)).resolves.toBe(refreshedLogin);
  });

  it("keeps the host file when the run did not change the login", async () => {
    const login = await mountHostLogin(sandbox, {
      connectCommand: "/connect:codex",
      hostPath: host.authFile,
      label: "Codex",
      sandboxHomePath: ".codex/auth.json",
    });

    await login.release();

    await expect(readHostFile(host.authFile)).resolves.toBe(refreshedLogin);
  });
});
