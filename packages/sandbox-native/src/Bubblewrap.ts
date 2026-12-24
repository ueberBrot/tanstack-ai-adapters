import type { SandboxProvider } from "@tanstack/ai-sandbox";
import * as Result from "effect/Result";

import { unsupportedPlatform } from "./bubblewrap/availability.ts";
import type { BubblewrapSandboxOptions } from "./bubblewrap/BubblewrapOptions.ts";
import { decodeOptions } from "./bubblewrap/options.ts";
import * as BubblewrapPlatform from "./bubblewrap/platform.ts";
import { bridgeMiddleware } from "./sandbox/bridges.ts";
import { createProvider } from "./sandbox/provider.ts";

export type { BlockedRequest } from "./net/BlockedRequest.ts";

export { hosts } from "./net/policy/Hosts.ts";

export { NativeSandboxUnavailableError } from "./platform/UnavailableError.ts";

export type { BubblewrapSandboxOptions } from "./bubblewrap/BubblewrapOptions.ts";

/**
 * Creates a `@tanstack/ai-sandbox` provider that runs every command in its own
 * Linux namespaces with `bwrap`. Commands can write only to the workspace and
 * their own temp folder, cannot read the denied secret files, and reach the
 * network only through a proxy in this process that forwards requests to the
 * allowed hosts: those of `network.allow`, and the model hosts of the harness
 * adapter that creates the sandbox. All sandboxes of one provider share that
 * proxy, and each sandbox has its own channel into it, so each keeps its own
 * allow-list.
 *
 * @remarks
 * The rules cover what exists when a command starts. While a command runs, it
 * can read a denied file, write a `filesystem.denyWrite` file or connect to a
 * unix socket that the host creates or replaces in that time. The next command
 * cannot.
 *
 * @param options - The workspace, the network allow-list, the environment
 * and the secrets.
 * @returns The provider.
 * @throws {@link NativeSandboxUnavailableError} On an operating system other
 * than Linux. `create()` rejects with it when `bwrap` is missing or cannot
 * start on this host.
 * @throws {@link TypeError} When an option is invalid.
 */
export const bubblewrapSandbox: (
  options?: BubblewrapSandboxOptions
) => SandboxProvider = (options = {}) => {
  const config = Result.getOrThrow(decodeOptions(options));
  const unavailable = unsupportedPlatform(process.platform);

  if (unavailable !== undefined) {
    throw unavailable;
  }

  return createProvider(
    BubblewrapPlatform.name,
    BubblewrapPlatform.layer,
    config
  );
};

/**
 * Chat middleware that lets the sandbox of a run reach the run's host tool
 * bridge. Harness adapters such as Claude Code and Codex serve TanStack tools
 * to the agent through a bridge on `127.0.0.1`, which a Bubblewrap sandbox
 * cannot reach on its own. With this middleware, the sandbox's proxy forwards
 * requests to the bridge that a run provisions, for the sandbox that
 * `withSandbox()` gives that run, on the bridge's port alone and until the
 * bridge closes. Other sandboxes and other loopback ports of the host stay
 * closed. With `network.allowLocalBinding`, a command also connects to the
 * bridge without the proxy. In a sandbox with network, it also adds a short
 * system prompt that tells the agent how to find out which host was blocked and
 * why. Claude Code with `systemPromptMode: "replace"` gets it in place of its
 * own prompt when the run has no system prompt, so give such a run one. With
 * `network.reportBlocked`, it also sends each blocked request into the chat
 * stream of the run. Add it after `withSandbox()`.
 */
export const withBubblewrapBridge = bridgeMiddleware("bubblewrap-bridge");
