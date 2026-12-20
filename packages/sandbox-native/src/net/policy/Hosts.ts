/**
 * Host names for `network.allow`, sorted by what needs them:
 * `allow: [...hosts.npm, ...hosts.github]`. A sandbox allows the hosts of
 * `claudeCode`, `codex` or `grokBuild` by itself when that harness adapter
 * creates it.
 */
export const hosts = Object.freeze({
  /**
   * The model API of Claude Code, and the host that refreshes a claude.ai
   * login.
   */
  claudeCode: Object.freeze([
    "api.anthropic.com",
    "platform.claude.com",
  ] as const),
  /** The model API of Codex, and the hosts of a ChatGPT login. */
  codex: Object.freeze([
    "api.openai.com",
    "chatgpt.com",
    "auth.openai.com",
  ] as const),
  /** GitHub over HTTPS: git, the API, archives, raw files and releases. */
  github: Object.freeze([
    "github.com",
    "api.github.com",
    "codeload.github.com",
    "raw.githubusercontent.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
  ] as const),
  /** The model API of Grok Build, and the hosts of a `grok login`. */
  grokBuild: Object.freeze([
    "api.x.ai",
    "cli-chat-proxy.grok.com",
    "auth.x.ai",
  ] as const),
  /** The npm registry. */
  npm: Object.freeze(["registry.npmjs.org"] as const),
} as const);
