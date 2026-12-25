import type { Logger } from "@tanstack/ai";

import type { BlockedRequest } from "../net/BlockedRequest.ts";

/**
 * Options for `bubblewrapSandbox()`. A path is absolute or starts with `~/`.
 * A `/` at the end, `//` and `.` in it change nothing.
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
   * `restoreSnapshot()` needs the same `network` options as the snapshot.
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
     * `false`. It needs `withBubblewrapBridge` in the run's middleware and does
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
   * TCP ports of the sandbox that the host can reach, as in
   * `dockerSandbox`, for example for the preview of a dev server.
   * `handle.ports.connect(port)` then returns
   * `{ url: "http://127.0.0.1:<port on the host>" }`, also when no server
   * listens on the port yet. Defaults to none. Has no effect when the policy
   * denies network: `connect()` then rejects.
   *
   * @remarks
   * The port on the host is a free one on `127.0.0.1` that opens with the
   * first `connect()` and closes with `destroy()`. Every program of the host
   * can connect to it. A server must listen on `127.0.0.1`, `::1` or every
   * address. Each command has its own loopback, so the provider asks the
   * running commands, the newest first, which of them has a server on the
   * port. It waits up to 5 seconds for each command and 15 seconds in all,
   * and then closes the connection. `61080` is refused, because each command
   * has its proxy there.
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
       * through a symbolic link in a writable folder, or through more than 32
       * symbolic links, is refused.
       */
      readonly files?: readonly string[];
    };
  };
  readonly filesystem?: {
    /**
     * Folders and files that commands may write besides the workspace and
     * the sandbox's temp folder, such as the cache of a package manager.
     * Leave out settings that programs outside the sandbox act on, such as
     * `~/.claude`: a command could add a hook there that runs unconfined.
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
     * through a symbolic link in a writable folder, or through more than 32
     * symbolic links, is refused. A link that a `*` entry matches, or that lies
     * in a protected folder, is protected itself, but not its target. A named
     * pipe stays writable: put it on `secrets.deny.files` instead.
     */
    readonly denyWrite?: readonly string[];
  };
}
