export const sandboxExec = "/usr/bin/sandbox-exec";

/** Why this host cannot run a native sandbox. */
export type UnavailableReason = "missing-sandbox-exec" | "unsupported-platform";

/**
 * Thrown when the host cannot run the sandbox: `seatbeltSandbox()` throws it
 * on an operating system other than macOS, and `create()` rejects with it
 * when `/usr/bin/sandbox-exec` cannot be run. `fixCommand` is a shell command
 * that fixes the host, when one exists.
 */
export class NativeSandboxUnavailableError extends Error {
  override readonly name = "NativeSandboxUnavailableError";
  /** Why the host cannot run the sandbox. */
  readonly reason: UnavailableReason;
  /** A shell command that fixes the host, when one exists. */
  readonly fixCommand: string | undefined;

  /** Creates the error; `fixCommand` stays unset when no command fixes the host. */
  constructor(reason: UnavailableReason, message: string, fixCommand?: string) {
    super(message);

    this.reason = reason;
    this.fixCommand = fixCommand;
  }
}

/**
 * Tells whether an operating system lacks Seatbelt.
 *
 * @param platform - A `process.platform` value.
 * @returns The error to throw, or `undefined` on macOS.
 */
export const unsupportedPlatform = (platform: string) =>
  platform === "darwin"
    ? undefined
    : new NativeSandboxUnavailableError(
        "unsupported-platform",
        platform === "linux"
          ? "seatbeltSandbox() runs only on macOS, and this host runs Linux. Use bubblewrapSandbox() from @ueberbrot/tanstack-ai-sandbox-native/bubblewrap on Linux; a later release of this package adds it."
          : `seatbeltSandbox() runs only on macOS, and this host runs ${platform}. This package has no sandbox for ${platform} yet.`
      );

/**
 * Describes a macOS host where `/usr/bin/sandbox-exec` cannot be found.
 *
 * @returns The error to reject with.
 */
export const missingSandboxExec = () =>
  new NativeSandboxUnavailableError(
    "missing-sandbox-exec",
    `seatbeltSandbox() runs commands with ${sandboxExec}, which macOS ships, but this process cannot find it. Check that the process does not run inside another sandbox or a container, and that \`ls -l ${sandboxExec}\` shows an executable file.`
  );
