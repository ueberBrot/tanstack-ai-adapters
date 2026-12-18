import { beforeAll, describe, expect, it } from "@effect/vitest";
import type { SandboxHandle } from "@tanstack/ai-sandbox";
import { mountHostLogin } from "@tanstack/ai-sandbox/host-login";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { isSupported, nativeSandbox } from "../platform.test-utils.ts";
import { onHost } from "../sandbox.test-utils.ts";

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

const readHostFile = Effect.fnUntraced(function* readHostFile(file: string) {
  return yield* onHost(
    Effect.gen(function* read() {
      const fs = yield* FileSystem.FileSystem;

      return (yield* fs.exists(file)) ? yield* fs.readFileString(file) : "";
    })
  );
});

describe.skipIf(!isSupported)("a host login lent to a Seatbelt sandbox", () => {
  let host = { authFile: "", home: "" };
  let sandbox: SandboxHandle;

  beforeAll(
    Effect.fnUntraced(function* setUp() {
      host = yield* fakeHome;

      yield* Effect.addFinalizer(() =>
        onHost(
          Effect.gen(function* removeFakeHome() {
            const fs = yield* FileSystem.FileSystem;

            yield* fs.remove(host.home, { recursive: true });
          })
        ).pipe(Effect.orDie)
      );

      sandbox = yield* Effect.acquireRelease(
        Effect.promise(async () => await nativeSandbox().create({})),
        (made) =>
          Effect.promise(async () => {
            await made.destroy();
          })
      );
    })
  );

  it.live(
    "lands in the sandbox's own home, comes back refreshed, and leaves the host file in place",
    Effect.fnUntraced(function* landsInTheSandbox() {
      const login = yield* Effect.promise(
        async () =>
          await mountHostLogin(sandbox, {
            connectCommand: "/connect:codex",
            hostPath: host.authFile,
            label: "Codex",
            sandboxHomePath: ".codex/auth.json",
          })
      );

      const inside = yield* Effect.promise(
        async () =>
          await sandbox.process.exec(
            `printf %s "$HOME"; echo; cat "$HOME/.codex/auth.json"; echo; printf %s '${refreshedLogin}' > "$HOME/.codex/auth.json" && echo refreshed`
          )
      );

      const [sandboxHome] = inside.stdout.split("\n");

      const inWorkspace = yield* Effect.promise(
        async () => await sandbox.process.exec("find . -name auth.json -print")
      );

      yield* Effect.promise(async () => {
        await login.release();
      });

      const leftInSandbox = yield* Effect.promise(
        async () => await sandbox.process.exec('ls -A "$HOME/.codex"')
      );

      expect(sandboxHome).not.toBe(host.home);
      expect(inside.stdout).toBe(`${sandboxHome}\n${hostLogin}\nrefreshed\n`);
      expect(inWorkspace.stdout).toBe("");
      expect(leftInSandbox.stdout).toBe("");

      expect(yield* readHostFile(host.authFile)).toBe(refreshedLogin);
    })
  );
});
