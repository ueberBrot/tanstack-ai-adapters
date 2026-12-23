import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { NativeSandboxUnavailableError } from "../platform/UnavailableError.ts";
import { bwrap } from "./launch.ts";

export const unsupportedPlatform = (platform: string) =>
  platform === "linux"
    ? undefined
    : new NativeSandboxUnavailableError(
        "unsupported-platform",
        platform === "darwin"
          ? "bubblewrapSandbox() runs only on Linux, and this host runs macOS. Use seatbeltSandbox() from @ueberbrot/tanstack-ai-sandbox-native/seatbelt on macOS."
          : `bubblewrapSandbox() runs only on Linux, and this host runs ${platform}. This package has no sandbox for ${platform} yet.`
      );

const installCommands = [
  [
    /debian|ubuntu/u,
    "sudo apt-get update && sudo apt-get install -y bubblewrap",
  ],
  [/fedora|rhel|centos/u, "sudo dnf install -y bubblewrap"],
  [/arch/u, "sudo pacman -S --noconfirm bubblewrap"],
  [/alpine/u, "sudo apk add bubblewrap"],
  [/suse/u, "sudo zypper install -y bubblewrap"],
] as const;

export const installCommandFor = (osRelease: string) => {
  const ids = osRelease
    .split("\n")
    .filter((line) => /^ID(?:_LIKE)?=/u.test(line))
    .join(" ");

  return installCommands.find(([distribution]) => distribution.test(ids))?.[1];
};

const readText = (path: string) =>
  FileSystem.FileSystem.use((fs) => fs.readFileString(path)).pipe(
    Effect.orElseSucceed(() => "")
  );

export const missingBubblewrap = readText("/etc/os-release").pipe(
  Effect.map(installCommandFor),
  Effect.flatMap((fixCommand) => {
    const how = fixCommand === undefined ? "" : `: ${fixCommand}`;

    return Effect.fail(
      new NativeSandboxUnavailableError(
        "missing-bubblewrap",
        `bubblewrapSandbox() runs commands with ${bwrap}, which this host does not have. Install the package bubblewrap${how}`,
        fixCommand
      )
    );
  })
);

export const singleExecutable = new NativeSandboxUnavailableError(
  "unsupported-runtime",
  "bubblewrapSandbox() starts the runtime of this process again to connect a command to its proxy, and a Node.js single executable starts the app instead. Run the app with node or bun, or compile it with bun build --compile."
);

const appArmorFix = [
  "sudo apt-get update && sudo apt-get install -y bubblewrap apparmor-profiles",
  "sudo cp /usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/",
  "sudo apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict",
].join(" && ");

const namespaceText =
  /^bwrap: (?:(?:Creating|No permissions to (?:create|create a|creating)) new namespace|setting up [gu]id map|error writing to setgroups|unshare |loopback: |Can't mount proc|Failed to make \/ slave)/mu;

const containerText =
  /No permissions to (?:create|create a|creating) new namespace|Can't mount proc|Failed to make \/ slave/u;

export const blockedBubblewrap = (stderr: string, appArmor: string) => {
  const text = stderr.trim();

  if (!namespaceText.test(stderr)) {
    return new NativeSandboxUnavailableError(
      "failed-test-command",
      `bubblewrapSandbox() cannot run a command in bubblewrap: ${text}`
    );
  }

  if (
    appArmor.trim() === "1" &&
    /setting up uid map|RTM_NEWADDR/u.test(stderr)
  ) {
    return new NativeSandboxUnavailableError(
      "blocked-user-namespaces",
      `bubblewrapSandbox() cannot start bubblewrap, because AppArmor on this host stops user namespaces for programs without a profile. Load the profile that Ubuntu ships for bubblewrap: ${appArmorFix}\nbubblewrap said: ${text}`,
      appArmorFix
    );
  }

  return new NativeSandboxUnavailableError(
    "blocked-user-namespaces",
    containerText.test(stderr)
      ? `bubblewrapSandbox() cannot start bubblewrap, because this host does not let it make namespaces. In a Docker container, start the container with --security-opt seccomp=unconfined --security-opt apparmor=unconfined --security-opt systempaths=unconfined. These options weaken the container. Outside a container, some kernels stop user namespaces with a setting: sudo sysctl -w kernel.unprivileged_userns_clone=1\nbubblewrap said: ${text}`
      : `bubblewrapSandbox() cannot run a command in bubblewrap.\nbubblewrap said: ${text}`
  );
};

export const appArmorRestriction = readText(
  "/proc/sys/kernel/apparmor_restrict_unprivileged_userns"
);
