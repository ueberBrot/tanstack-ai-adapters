/**
 * Host names for `network.allow`, sorted by what needs them:
 * `allow: [...hosts.npm, ...hosts.github]`. A sandbox allows the hosts of
 * `claudeCode`, `codex` or `grokBuild` by itself when that harness adapter
 * creates it.
 */
export const hosts = {
  /**
   * The model API of Claude Code, and the host that refreshes a claude.ai
   * login.
   */
  claudeCode: ["api.anthropic.com", "platform.claude.com"],
  /** The model API of Codex, and the hosts of a ChatGPT login. */
  codex: ["api.openai.com", "chatgpt.com", "auth.openai.com"],
  /** GitHub over HTTPS: git, the API, archives, raw files and releases. */
  github: [
    "github.com",
    "api.github.com",
    "codeload.github.com",
    "raw.githubusercontent.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
  ],
  /** The model API of Grok Build, and the hosts of a `grok login`. */
  grokBuild: ["api.x.ai", "cli-chat-proxy.grok.com", "auth.x.ai"],
  /** The npm registry. */
  npm: ["registry.npmjs.org"],
} as const;
