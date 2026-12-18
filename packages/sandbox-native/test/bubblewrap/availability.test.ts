import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as UserDirectories from "effect/persistence/UserDirectories";
import * as Result from "effect/Result";

import {
  bubblewrapSandbox,
  NativeSandboxUnavailableError,
} from "../../src/Bubblewrap.ts";
import {
  blockedBubblewrap,
  installCommandFor,
} from "../../src/bubblewrap/availability.ts";
import { decodeOptions } from "../../src/bubblewrap/options.ts";
import * as BubblewrapPlatform from "../../src/bubblewrap/platform.ts";
import { Platform } from "../../src/platform/platform.ts";
import { createProvider } from "../../src/sandbox/provider.ts";
import { hostWithCommands } from "../sandbox.test-utils.ts";

const realPlatform = process.platform;

const pretendPlatform = (platform: string) => {
  Object.defineProperty(process, "platform", { value: platform });
};

const call = () => bubblewrapSandbox();

const checkWithout = Effect.fnUntraced(function* checkWithout(
  osRelease: string
) {
  return yield* Effect.gen(function* checkOnHost() {
    const fs = yield* FileSystem.FileSystem;

    const host = Layer.succeed(FileSystem.FileSystem, {
      ...fs,
      access: (_path, options) => fs.access("/missing", options),
      readFileString: () => Effect.succeed(osRelease),
    });

    return yield* Platform.pipe(
      Effect.flatMap(({ check }) => check),
      Effect.provide(BubblewrapPlatform.layer.pipe(Layer.provide(host))),
      Effect.flip
    );
  }).pipe(
    Effect.provide(UserDirectories.layer),
    Effect.provide(hostWithCommands)
  );
});

describe("the host check of bubblewrapSandbox()", () => {
  afterEach(() => {
    pretendPlatform(realPlatform);
  });

  it.each([
    { hint: "seatbeltSandbox()", platform: "darwin" },
    { hint: "win32", platform: "win32" },
  ])("throws on $platform and names $hint", ({ hint, platform }) => {
    pretendPlatform(platform);

    expect(call).toThrow(NativeSandboxUnavailableError);
    expect(call).toThrow(hint);

    expect(call).toThrow(
      expect.objectContaining({ reason: "unsupported-platform" })
    );
  });

  it.live(
    "refuses a host without bwrap and gives the command that installs it",
    Effect.fnUntraced(function* refusesAHostWithout() {
      const refused = yield* checkWithout("ID=ubuntu\nID_LIKE=debian\n");

      const fixCommand =
        "sudo apt-get update && sudo apt-get install -y bubblewrap";

      expect(refused).toMatchObject({
        fixCommand,
        reason: "missing-bubblewrap",
      });

      expect(refused.message).toContain(fixCommand);
    })
  );

  it("refuses create() on a host without bwrap before it touches the state folder", async () => {
    const touched: string[] = [];

    const host = Layer.effect(
      FileSystem.FileSystem,
      FileSystem.FileSystem.pipe(
        Effect.map(
          (fs) =>
            ({
              ...fs,
              access: (_path, options) => fs.access("/missing", options),
              makeDirectory: (path) => {
                touched.push(path);

                return fs.access("/missing");
              },
            }) satisfies FileSystem.FileSystem
        )
      )
    );

    const provider = createProvider(
      BubblewrapPlatform.name,
      BubblewrapPlatform.layer.pipe(Layer.provide(host)),
      Result.getOrThrow(decodeOptions({}))
    );

    await expect(provider.create({})).rejects.toThrow(
      expect.objectContaining({ reason: "missing-bubblewrap" })
    );

    expect(touched).toStrictEqual([]);
  });

  it.live(
    "gives no command on a distribution it does not know",
    Effect.fnUntraced(function* givesNoCommandOn() {
      const refused = yield* checkWithout(
        'ID=void\nHOME_URL="https://search.example/"\n'
      );

      expect(refused).toMatchObject({ reason: "missing-bubblewrap" });
      expect(refused).not.toHaveProperty("fixCommand", expect.any(String));
    })
  );

  it.each([
    { installer: "apt-get", osRelease: 'NAME="Debian"\nID=debian\n' },
    { installer: "apt-get", osRelease: "ID=linuxmint\nID_LIKE=ubuntu\n" },
    { installer: "dnf", osRelease: 'ID="rhel"\nID_LIKE="fedora"\n' },
    { installer: "pacman", osRelease: "ID=arch\n" },
    { installer: "apk", osRelease: "ID=alpine\n" },
    { installer: "zypper", osRelease: 'ID="opensuse-leap"\nID_LIKE="suse"\n' },
  ])("installs with $installer for $osRelease", ({ installer, osRelease }) => {
    expect(installCommandFor(osRelease)).toContain(`sudo ${installer} `);
  });

  it.each([
    {
      appArmor: "1\n",
      fix: "apparmor_parser",
      hint: "Load the profile",
      stderr: "bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted\n",
    },
    {
      appArmor: "1\n",
      fix: "apparmor_parser",
      hint: "Load the profile",
      stderr: "bwrap: setting up uid map: Permission denied\n",
    },
    {
      appArmor: "",
      hint: "--security-opt systempaths=unconfined",
      stderr:
        "bwrap: No permissions to create a new namespace, likely because the kernel does not allow non-privileged user namespaces.\n",
    },
    {
      appArmor: "",
      hint: "--security-opt systempaths=unconfined",
      stderr:
        "bwrap: No permissions to creating new namespace, likely because the kernel does not allow non-privileged user namespaces.\n",
    },
    {
      appArmor: "0\n",
      hint: "--security-opt systempaths=unconfined",
      stderr:
        "bwrap: Can't mount proc on /newroot/proc: Operation not permitted\n",
    },
    {
      appArmor: "0\n",
      hint: "cannot run a command in bubblewrap",
      stderr:
        "bwrap: Creating new namespace failed: nesting depth or /proc/sys/user/max_*_namespaces exceeded (ENOSPC)\n",
    },
    {
      appArmor: "0\n",
      hint: "cannot run a command in bubblewrap",
      stderr: "bwrap: setting up uid map: Permission denied\n",
    },
    {
      appArmor: "0\n",
      hint: "cannot run a command in bubblewrap",
      stderr: "bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted\n",
    },
    {
      appArmor: "0\n",
      cause: "failed-test-command",
      hint: "cannot run a command in bubblewrap",
      stderr: "bwrap: something else\n",
    },
    {
      appArmor: "1\n",
      cause: "failed-test-command",
      hint: "cannot run a command in bubblewrap",
      stderr: "bubblewrap: the relay to the proxy did not start\n",
    },
    {
      appArmor: "0\n",
      cause: "failed-test-command",
      hint: "cannot run a command in bubblewrap",
      stderr:
        "bwrap: Can't create file at /srv/namespace/key: Read-only file system\n",
    },
  ])("explains $stderr", ({ appArmor, cause, fix, hint, stderr }) => {
    const { fixCommand, message, reason } = blockedBubblewrap(stderr, appArmor);

    expect(reason).toBe(cause ?? "blocked-user-namespaces");
    expect(message).toContain(hint);
    expect(message).toContain(stderr.trim());
    expect(fixCommand ?? "").toContain(fix ?? "");
    expect(fixCommand === undefined).toBe(fix === undefined);
  });
});
