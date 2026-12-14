/**
 * Options for `seatbeltSandbox()`. A path is absolute or starts with `~/`.
 */
export interface SeatbeltSandboxOptions {
  /**
   * The host folder that backs the workspace, as in `localProcessSandbox`.
   * Commands work in it and may write to it. It stays after `destroy()`
   * unless `removeOnDestroy` is `true`. Without it, every sandbox gets a new
   * folder in `baseDir` that `destroy()` removes.
   */
  readonly dir?: string;
  /**
   * The folder in which sandboxes get their own folders, as in
   * `localProcessSandbox`. Defaults to the system temp folder.
   */
  readonly baseDir?: string;
  /**
   * Whether `destroy()` removes the workspace folder, as in
   * `localProcessSandbox`. Defaults to `true` without `dir` and `false` with
   * it.
   */
  readonly removeOnDestroy?: boolean;
  /**
   * Environment variables that no command gets, as in `localProcessSandbox`.
   * The same as `secrets.deny.env`.
   */
  readonly scrubEnv?: readonly string[];
  readonly network?: {
    /**
     * The hosts that commands may reach through the proxy: exact names such
     * as `api.github.com`, `*.example.com` for all subdomains (not
     * `example.com` itself), or IP addresses. Ports are not part of an entry.
     * Nothing is allowed by default.
     */
    readonly allow?: readonly string[];
    /**
     * Lets commands listen on loopback ports and connect to any loopback
     * port, so a test suite can start its own server and call it. Defaults
     * to `false`. Unix sockets in the workspace, home and temp folders work
     * without it.
     *
     * @remarks
     * With `true`, commands can connect to every loopback port of the Mac:
     * your own local services, the proxy channels of other sandboxes, whose
     * allow-lists then apply, and their tool bridges. A command can also take
     * a loopback port before a host program that expects it, such as the
     * login callback of a CLI. Has no effect when the policy denies network.
     */
    readonly allowLocalBinding?: boolean;
  };
  /**
   * Host environment variables that commands get. Every command gets `PATH`,
   * `LANG` and `LC_ALL` of the host, and no other host variable unless it is
   * listed here. `HOME` is always the sandbox's own home folder.
   */
  readonly passEnv?: readonly string[];
  readonly secrets?: {
    /** Secrets that never enter the sandbox. */
    readonly deny?: {
      /**
       * Environment variables that no command gets, even when `passEnv`, the
       * sandbox's `env` or a command's `env` names them.
       */
      readonly env?: readonly string[];
      /**
       * Files and folders that commands can neither read nor change, on top
       * of the defaults: `~/.ssh`, `~/.aws`, `~/.azure`, `~/.config/gcloud`,
       * `~/.config/gh`, `~/.docker`, `~/.git-credentials`, `~/.gnupg`,
       * `~/.kube`, `~/.netrc` and, unless `keychain` is `true`,
       * `~/Library/Keychains`.
       */
      readonly files?: readonly string[];
    };
  };
  /**
   * Lets commands use your login Keychain. Defaults to `false`.
   *
   * @remarks
   * With `true`, every command can ask `securityd` for any item in your
   * login Keychain that a command line tool may read without a prompt, such
   * as the logins that `gh`, `git` or Claude Code keep there, and not only the
   * login of the agent you run. Prefer a token in the sandbox's `env`, for
   * example `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`.
   */
  readonly keychain?: boolean;
  readonly filesystem?: {
    /**
     * Folders and files that commands may write besides the workspace and
     * the sandbox's temp folder, such as `~/.claude` for Claude Code.
     * Commands cannot put a symbolic link in place of an entry or of a folder
     * above it.
     */
    readonly allowWrite?: readonly string[];
    /**
     * Files and folders that commands may not write, inside `dir` and inside
     * each `allowWrite` entry, such as `.envrc`, `.vscode`, `.husky` or
     * `.github/workflows`. Commands can neither create, change, remove,
     * rename nor link them, nor rename a folder above them, except a folder
     * above a match of `**`.
     *
     * @remarks
     * An entry that starts with `/` or `~/` is a path. Any other entry is a
     * pattern relative to `dir` and to each `allowWrite` entry: `*` stands
     * for any part of one name, `?` for one character, and `**` for any
     * number of folders, so `**\/.envrc` names `.envrc` in every folder.
     * Matching ignores case, as macOS does. The part of a pattern from its
     * last `**` before a name holds in every folder that commands write, the
     * sandbox's home and temp folders included, because a command may move a
     * folder above a match there. `destroy()` keeps a match in the sandbox's
     * own folders and rejects with an error that names it.
     */
    readonly denyWrite?: readonly string[];
  };
}
