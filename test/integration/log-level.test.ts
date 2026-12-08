import { spawnSync } from "node:child_process";

import { beforeAll, describe, expect, it } from "vite-plus/test";

const driverUrl = new URL("../../src/index.ts", import.meta.url).href;

describe.each([
  { config: {}, env: {}, log: /^$/u, name: "default" },
  {
    config: { logLevel: "info" },
    env: {},
    log: /sidecar process started/u,
    name: "option",
  },
  {
    config: {},
    env: { AGENTOS_LOG_LEVEL: "info" },
    log: /sidecar process started/u,
    name: "environment variable",
  },
  {
    config: { logLevel: "off" },
    env: { AGENTOS_LOG_LEVEL: "info" },
    log: /^$/u,
    name: "option over environment variable",
  },
])("log level from $name", ({ config, env, log }) => {
  let stderr = "";

  beforeAll(() => {
    const script = `
      import { createAgentOsCodeMode } from "${driverUrl}";

      const tool = { description: "", inputSchema: { type: "object" }, name: "tool" };
      const { tool: run } = createAgentOsCodeMode({
        ...${JSON.stringify(config)},
        tools: [{ ...tool, execute: () => 1 }],
      });

      await run.execute({
        typescriptCode: 'require("node:child_process").execFileSync("sh", ["-c", "true"])',
      });
    `;

    ({ stderr } = spawnSync(
      process.execPath,
      ["--input-type=module", "--eval", script],
      {
        encoding: "utf-8",
        env: { HOME: process.env["HOME"], PATH: process.env["PATH"], ...env },
        timeout: 9000,
      }
    ));
  });

  it("decides what agentOS writes to stderr", () => {
    expect(stderr).toMatch(log);
  });
});
