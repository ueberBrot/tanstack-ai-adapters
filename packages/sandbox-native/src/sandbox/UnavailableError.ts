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

  /**
   * Creates the error.
   *
   * @param reason - Why the sandbox cannot run.
   * @param message - The text for the user.
   * @param fixCommand - The command that fixes the host. Leave it out when
   * none does.
   */
  constructor(reason: UnavailableReason, message: string, fixCommand?: string) {
    super(message);

    this.reason = reason;
    this.fixCommand = fixCommand;
  }
}
