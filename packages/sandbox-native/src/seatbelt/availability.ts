import { NativeSandboxUnavailableError } from "../sandbox/UnavailableError.ts";

export const sandboxExec = "/usr/bin/sandbox-exec";

export const unsupportedPlatform = (platform: string) =>
  platform === "darwin"
    ? undefined
    : new NativeSandboxUnavailableError(
        "unsupported-platform",
        platform === "linux"
          ? "seatbeltSandbox() runs only on macOS, and this host runs Linux. Use bubblewrapSandbox() from @ueberbrot/tanstack-ai-sandbox-native/bubblewrap on Linux; a later release of this package adds it."
          : `seatbeltSandbox() runs only on macOS, and this host runs ${platform}. This package has no sandbox for ${platform} yet.`
      );

export const missingSandboxExec = () =>
  new NativeSandboxUnavailableError(
    "missing-sandbox-exec",
    `seatbeltSandbox() runs commands with ${sandboxExec}, which macOS ships, but this process cannot find it. Check that the process does not run inside another sandbox or a container, and that \`ls -l ${sandboxExec}\` shows an executable file.`
  );
