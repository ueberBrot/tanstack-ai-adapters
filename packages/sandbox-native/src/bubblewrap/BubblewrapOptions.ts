/**
 * Options for `bubblewrapSandbox()`. A path is absolute or starts with `~/`.
 */
export interface BubblewrapSandboxOptions {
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
     * Lets commands call their own servers on loopback without the proxy, so
     * a test suite can start its own server and call it. Defaults to `false`.
     *
     * @remarks
     * Every command has its own loopback, which no other command, no other
     * machine and no program of the host can reach. A command can listen on
     * ports without this option too. The option only sets `NO_PROXY` for
     * loopback addresses, and lets a command connect directly to the tool
     * bridges of its run that were open when it started. Commands never reach
     * another port of the host. Has no effect when the policy denies network.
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
       * `~/.kube` and `~/.netrc`.
       *
       * @remarks
       * A path that does not exist cannot be created either when a command
       * could write the folder above it: an empty folder stands there, also
       * on the host, until the command ends. A file that the host creates
       * while a command runs is readable for that command. A path that leads
       * through a symbolic link in a writable folder is refused.
       */
      readonly files?: readonly string[];
    };
    /**
     * Secrets that commands use but never see: a variable's name, and the
     * exact host names that may receive its value, such as
     * `{ ANTHROPIC_API_KEY: ["api.anthropic.com"] }`. The value comes from
     * the sandbox's or a command's `env`, or from the host environment.
     * Commands get a random placeholder instead. The proxy puts the real
     * value in its place in requests to the listed hosts, which
     * `network.allow` must cover.
     *
     * @remarks
     * Only HTTPS requests get the real value, and only in a header that
     * carries credentials: `Authorization`, also inside `Basic`, and headers
     * named `token`, `api-key` or `apikey`, or ending in one of these after a
     * `-` or `_`, such as `x-api-key`. To read such a request, the proxy
     * answers as the listed host with a certificate that
     * only this sandbox trusts, through `SSL_CERT_FILE`,
     * `NODE_EXTRA_CA_CERTS`, `CURL_CA_BUNDLE`, `GIT_SSL_CAINFO` and
     * `REQUESTS_CA_BUNDLE`. A program that ignores these variables cannot
     * reach a listed host. Connections to every other host stay encrypted
     * end to end.
     */
    readonly mask?: Readonly<Record<string, readonly string[]>>;
  };
  readonly filesystem?: {
    /**
     * Folders and files that commands may write besides the workspace and
     * the sandbox's temp folder, such as `~/.claude` for Claude Code.
     * Commands cannot put a symbolic link in place of an entry or of a folder
     * above it. `create()` makes an entry that does not exist as a folder, so
     * create a file before you list it. A command can change such a file but
     * not replace it with another one.
     */
    readonly allowWrite?: readonly string[];
    /**
     * Files and folders that commands and `sandbox.fs` may not write, inside
     * `dir` and inside each `allowWrite` entry, such as `.envrc`, `.vscode`,
     * `.husky` or `.github/workflows`. They can neither create, change,
     * remove, rename nor link them, nor remove or rename a folder above them.
     *
     * @remarks
     * An entry that starts with `/` or `~/` is a path that applies as given.
     * Any other entry is a path relative to `dir` and to each `allowWrite`
     * entry. Its last name may hold `*` for any part of that name, as in
     * `.github/workflows/*.yml`; commands can then create no new name in that
     * folder at all. `*` never matches `/`, and is refused in a folder name
     * and directly in `dir`, as in `.env*`: name the files instead. `?` is
     * refused too. Matching respects case. An entry that does not exist is an
     * empty folder while a command runs, also on the host. An entry that leads
     * through a symbolic link in a writable folder is refused.
     */
    readonly denyWrite?: readonly string[];
  };
}
