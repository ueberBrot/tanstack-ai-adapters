/** Why this host cannot run a native sandbox. */
export type UnavailableReason =
  | "blocked-user-namespaces"
  | "failed-test-command"
  | "missing-bubblewrap"
  | "missing-sandbox-exec"
  | "unsupported-platform"
  | "unsupported-runtime";

/**
 * Thrown when the host cannot run the sandbox. `seatbeltSandbox()` throws it
 * on an operating system other than macOS, and `bubblewrapSandbox()` on one
 * other than Linux. `create()` rejects with it when `/usr/bin/sandbox-exec` or
 * `/usr/bin/bwrap` cannot be run, when the host does not let `bwrap` make
 * namespaces, when the command that tests the sandbox on Linux fails for
 * another reason, or when the app runs as a Node.js single executable there.
 * `fixCommand` is a shell command that fixes the host, when one exists.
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
