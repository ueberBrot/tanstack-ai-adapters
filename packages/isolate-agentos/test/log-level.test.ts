import * as NodeServices from "@effect/platform-node/NodeServices";
import { beforeAll, describe, expect, it } from "@effect/vitest";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Stream from "effect/Stream";

const driverUrl = new URL("../src/index.ts", import.meta.url).href;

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

  beforeAll(
    Effect.fnUntraced(function* setUp() {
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

      stderr = yield* Config.all({
        HOME: Config.String("HOME"),
        PATH: Config.String("PATH"),
      }).pipe(
        Effect.flatMap((hostEnv) =>
          ChildProcess.make(
            process.execPath,
            ["--input-type=module", "--eval", script],
            { env: { ...hostEnv, ...env }, stdout: "ignore" }
          )
        ),
        Effect.flatMap((host) =>
          Stream.mkString(Stream.decodeText(host.stderr))
        ),
        Effect.scoped,
        Effect.timeout("9 seconds"),
        Effect.provide(NodeServices.layer)
      );
    })
  );

  it("decides what agentOS writes to stderr", () => {
    expect(stderr).toMatch(log);
  });
});
