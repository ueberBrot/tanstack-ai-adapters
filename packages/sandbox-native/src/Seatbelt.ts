import type { SandboxProvider } from "@tanstack/ai-sandbox";
import * as Result from "effect/Result";

import { bridgeMiddleware } from "./sandbox/bridges.ts";
import { createProvider } from "./sandbox/provider.ts";
import { unsupportedPlatform } from "./seatbelt/availability.ts";
import { decodeOptions } from "./seatbelt/options.ts";
import * as SeatbeltPlatform from "./seatbelt/platform.ts";
import type { SeatbeltSandboxOptions } from "./seatbelt/SeatbeltOptions.ts";

export type { BlockedRequest } from "./net/BlockedRequest.ts";

export { hosts } from "./net/policy/Hosts.ts";

export { NativeSandboxUnavailableError } from "./platform/UnavailableError.ts";

export type { SeatbeltSandboxOptions } from "./seatbelt/SeatbeltOptions.ts";

/**
 * Creates a `@tanstack/ai-sandbox` provider that runs every command under a
 * macOS Seatbelt profile. Commands can write only to the workspace and their
 * own temp folder, cannot read the denied secret files, and reach the network
 * only through a proxy in this process that forwards requests to the allowed
 * hosts: those of `network.allow`, and the model hosts of the harness adapter
 * that creates the sandbox. All sandboxes of one provider share that proxy,
 * and each sandbox has its own channel into it, so each keeps its own
 * allow-list. With `network.allowLocalBinding`, commands also connect straight
 * to every port of the Mac, the other channels included, and may listen on
 * every interface.
 *
 * @param options - The workspace, the network allow-list, the environment
 * and the secrets.
 * @returns The provider.
 * @throws {@link NativeSandboxUnavailableError} On an operating system other
 * than macOS. `create()` rejects with it when `/usr/bin/sandbox-exec` is
 * missing.
 * @throws {@link TypeError} When an option is invalid.
 */
export const seatbeltSandbox: (
  options?: SeatbeltSandboxOptions
) => SandboxProvider = (options = {}) => {
  const config = Result.getOrThrow(decodeOptions(options));
  const unavailable = unsupportedPlatform(process.platform);

  if (unavailable !== undefined) {
    throw unavailable;
  }

  return createProvider(SeatbeltPlatform.name, SeatbeltPlatform.layer, config);
};

/**
 * Chat middleware that lets the sandbox of a run reach the run's host tool
 * bridge. Harness adapters such as Claude Code and Codex serve TanStack tools
 * to the agent through a bridge on `127.0.0.1`, which a Seatbelt sandbox
 * cannot reach on its own. With this middleware, the sandbox's proxy forwards
 * requests to the bridge that a run provisions, for the sandbox that
 * `withSandbox()` gives that run, on the bridge's port alone and until the
 * bridge closes. Other sandboxes and other loopback ports stay closed, unless
 * `network.allowLocalBinding` lets commands connect to every port directly.
 * In a sandbox with network, it also adds a short system prompt that tells the
 * agent how to find out which host was blocked and why. Claude Code with
 * `systemPromptMode: "replace"` gets it in place of its own prompt when the run
 * has no system prompt, so give such a run one. With `network.reportBlocked`,
 * it also sends each blocked request into the chat stream of the run. Add it
 * after `withSandbox()`.
 */
export const withSeatbeltBridge = bridgeMiddleware("seatbelt-bridge");
