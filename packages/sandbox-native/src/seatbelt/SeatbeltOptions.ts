import type { Logger } from "@tanstack/ai";

import type { BlockedRequest } from "../net/BlockedRequest.ts";

/**
 * Options for `seatbeltSandbox()`. A path is absolute or starts with `~/`.
 * A `/` at the end, `//` and `.` in it change nothing.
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
   * it. When `dir` is a symbolic link, `destroy()` removes the link and keeps
   * the folder it leads to. When it cannot remove the link, it still removes
   * the sandbox's own folders, and then rejects.
   */
  readonly removeOnDestroy?: boolean;
  /**
   * Turns on `fork()` of a sandbox, which gives a new sandbox with a copy of
   * the workspace and the home folder. Defaults to `false`: `fork()` throws an
   * `UnsupportedCapabilityError`.
   *
   * @remarks
   * A fork gets new folders in `baseDir`, also when the provider has `dir`.
   * It never removes `dir`, and `destroy()` always removes the fork. Its
   * commands can write `dir` only when a provider without this `dir` resumes
   * the fork and its `filesystem.allowWrite` holds the folder.
   * The copy leaves out the files of `secrets.deny.files`, the temp folder, and
   * the variables of `create()` and `env.set()`. The home folder is copied
   * whole, so a login that an agent keeps there is in the fork too. Commands of
   * the sandbox go on while it is copied, so stop those that write first.
   */
  readonly fork?: boolean;
  /**
   * Turns on `snapshot()` of a sandbox, and `restoreSnapshot()` and
   * `deleteSnapshot()` of the provider. Defaults to `false`: `snapshot()`
   * throws an `UnsupportedCapabilityError`. Works only without `dir`.
   *
   * @remarks
   * With `true`, `defineSandbox()` of TanStack makes a snapshot of its own
   * after every setup, because `lifecycle.snapshot` then defaults to
   * `"after-setup"`. Set it to `"after-run"` or `"none"` to change that.
   *
   * A snapshot is a copy of the workspace and the home folder in a folder of
   * its own in `baseDir`. It leaves out what a fork leaves out. No command can
   * change it, so `create()` refuses a `baseDir` in a `filesystem.allowWrite`
   * entry. It stays after `destroy()` of its sandbox, until `deleteSnapshot()`.
   * `restoreSnapshot()` needs the same `network` options, and the same `trustd`,
   * as the snapshot.
   */
  readonly snapshots?: boolean;
  /**
   * Environment variables that no command gets, as in `localProcessSandbox`.
   * The same as `secrets.deny.env`.
   */
  readonly scrubEnv?: readonly string[];
  /**
   * Gets every warning of the provider, as in `localProcessSandbox`. TanStack
   * AI's loggers fit. `meta.error` holds the message of the error behind the
   * warning, when there is one. An error that `warn` throws is ignored,
   * and so is a rejected promise that it returns.
   *
   * @remarks
   * Without it, the provider writes its warnings to the console. TanStack's own
   * providers are silent then. To silence this one, pass a `warn` that does
   * nothing.
   */
  readonly logger?: Pick<Logger, "warn">;
  readonly network?: {
    /**
     * The hosts that commands may reach through the proxy: exact names such
     * as `api.github.com`, `*.example.com` for all subdomains (not
     * `example.com` itself), or IP addresses. Ports are not part of an entry.
     * `hosts` has lists for common tools. `"all"` allows every public host on
     * every port, and never an address of this computer, or a private,
     * link-local or cloud metadata address.
     *
     * @remarks
     * The model hosts of Claude Code, Codex and Grok Build are allowed without
     * an entry in the sandboxes that these adapters create. Nothing else is
     * allowed by default. A sandbox keeps the model hosts of the adapter that
     * created it, so list those of the second adapter when a thread changes
     * its adapter. A command can send what it can read to every allowed host.
     * To close the network, the model hosts included, set
     * `capabilities: { network: "deny" }` in the sandbox's policy.
     */
    readonly allow?: "all" | readonly string[];
    /**
     * Called for each request that the network rules refuse, for example to
     * show the user which host is missing from `allow`. The request gets its
     * answer without waiting for it. When it throws or rejects, the provider
     * logs a warning. While 100 calls of a sandbox have not settled, the
     * provider skips further calls for it.
     */
    readonly onBlocked?: (blocked: BlockedRequest) => void | Promise<void>;
    /**
     * Sends a `CUSTOM` event with the name `sandbox.network.blocked` and a
     * {@link BlockedRequest} as its value into the chat stream, for each
     * request that the network rules refuse while a run goes on. Defaults to
     * `false`. It needs `withSeatbeltBridge` in the run's middleware and does
     * nothing without it. `onBlocked` works with and without it.
     *
     * @remarks
     * Runs that use one sandbox at the same time each get the events of the
     * whole sandbox. While the adapter sends nothing and no tool runs, an event
     * waits for the adapter's next chunk. While 1,000 events of a run wait for
     * the reader of its stream, the provider skips further events for it.
     * Put a middleware that drops or changes these events after the bridge
     * middleware, or the dropped ones count as waiting.
     * Requests of the workspace setup that `withSandbox()` does give no event,
     * because it ends before the bridge middleware starts.
     */
    readonly reportBlocked?: boolean;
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
   * TCP ports of the sandbox that the host can reach, as in
   * `dockerSandbox`, for example for the preview of a dev server.
   * `handle.ports.connect(port)` then returns
   * `{ url: "http://127.0.0.1:<port on the host>" }`, also when no server
   * listens on the port yet. Defaults to none. Has no effect when the policy
   * denies network: `connect()` then rejects.
   *
   * @remarks
   * Commands may listen on these ports, and on no other port, and connect to
   * them. The sandbox has no network of its own, so the port on the host is
   * the same port. Three things follow. Let the server listen on `127.0.0.1`:
   * Seatbelt cannot limit a listener to loopback, so other machines on your
   * network can reach a server on `0.0.0.0` unless a firewall stops them.
   * Give each sandbox its own ports, and none that a program of the host
   * uses: two servers cannot share a port, commands can connect to the
   * program that has it, and a command can take it before that program. A
   * process that outlives `destroy()` keeps the port.
   */
  readonly publishPorts?: readonly number[];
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
       * `~/Library/Keychains`. A path that leads through more than 32 symbolic
       * links is refused.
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
  /**
   * Lets commands check certificates with `trustd`, the service of macOS.
   * Defaults to `false`: commands get `SSL_CERT_FILE`, which names a file with
   * the root certificates of macOS. Set it for a program that ignores the
   * file and fails with `OSStatus -26276`. Has no effect when the policy
   * denies network.
   *
   * @remarks
   * `trustd` fetches the URLs in a certificate outside the sandbox and the
   * proxy. With `true`, a command can put what it read into such a URL and so
   * send it to any host, also to one that `network.allow` does not list.
   */
  readonly trustd?: boolean;
  readonly filesystem?: {
    /**
     * Folders and files that commands may write besides the workspace and
     * the sandbox's temp folder, such as the cache of a package manager.
     * Leave out settings that programs outside the sandbox act on, such as
     * `~/.claude`: a command could add a hook there that runs unconfined.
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
     * place. `?` is refused too, and so is a path with `/` or `~/` that leads
     * through more than 32 symbolic links. Matching ignores case, as macOS
     * does. When the path of an entry leads through a symbolic link, what it
     * leads to is protected too. A link that a `*` entry matches, or that lies
     * in a protected folder, is protected itself, but not its target.
     */
    readonly denyWrite?: readonly string[];
  };
}
