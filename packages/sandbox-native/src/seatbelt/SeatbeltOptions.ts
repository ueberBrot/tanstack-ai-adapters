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
     * Lets commands listen on TCP ports and connect straight to any port of
     * this Mac, so a test suite can start its own server and call it.
     * Defaults to `false`. Unix sockets in the sandbox's home and temp
     * folders, and in its workspace without `dir`, work without it.
     *
     * @remarks
     * With `true`, a command's server may be reachable from the network.
     * Seatbelt cannot limit a listener to loopback: its address filter knows
     * only "this Mac", so a command can listen on every interface, and other
     * machines on your network can connect unless a firewall stops them.
     * Commands can also connect to every port of the Mac, on loopback and on
     * its other addresses: your own local services, the proxy channels of
     * other sandboxes, whose allow-lists then apply, and their tool bridges.
     * A command can take a port before a host program that expects it, such
     * as the login callback of a CLI. A process that outlives `destroy()`
     * keeps these rights. Has no effect when the policy denies network.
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
       *
       * @remarks
       * A command can still read the environment of every process of your
       * user, your own process included, through `sysctl` with
       * `KERN_PROCARGS2`, and no Seatbelt rule stops that. Start your process
       * without the secrets that commands must not see.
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
     * A command can read the environment of your process, see `deny.env`, so
     * pass the value in `env` and start your process without it.
     */
    readonly mask?: Readonly<Record<string, readonly string[]>>;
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
     * Files and folders that commands and `sandbox.fs` may not write, inside
     * `dir` and inside each `allowWrite` entry, such as `.envrc`, `.vscode`,
     * `.husky` or `.github/workflows`. They can neither create, change,
     * remove, rename nor link them, nor remove or rename a folder above them.
     *
     * @remarks
     * An entry that starts with `/` or `~/` is a path that applies as given.
     * Any other entry is a path relative to `dir` and to each `allowWrite`
     * entry. Its last name may hold `*` for any part of that name, as in
     * `.github/workflows/*.yml`. `*` never matches `/`, and is refused in a
     * folder name, because a command could move a folder of a new name into
     * place. `?` is refused too. Matching ignores case, as macOS does.
     */
    readonly denyWrite?: readonly string[];
  };
}
