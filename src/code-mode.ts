import type { NetworkPermissions } from "@rivet-dev/agentos";
import { createCodeMode } from "@tanstack/ai-code-mode";
import type {
  CodeModeToolConfig,
  CreateCodeModeResult,
} from "@tanstack/ai-code-mode";

import { createAgentOsIsolateDriver } from "./isolate-driver.ts";
import type { AgentOsIsolateDriverConfig } from "./isolate-driver.ts";

/** Options for {@link createAgentOsCodeMode}. */
export interface AgentOsCodeModeConfig
  extends
    Omit<CodeModeToolConfig, "driver">,
    Pick<AgentOsIsolateDriverConfig, "logLevel" | "vm"> {}

const describeNetwork = (network: NetworkPermissions = "deny") => {
  if (network === "deny") {
    return "There is no internet access.";
  }

  const access =
    network === "allow"
      ? "Internet access is available."
      : "Internet access is limited. Requests to some addresses are blocked.";

  // WARNING: Remove the Python note when https://github.com/rivet-dev/agentos/issues/2170 is fixed.
  return `${access} Use \`fetch\` for requests, because Python has no internet access.`;
};

const shellNote =
  '\n- Run shell commands with `execFileSync("sh", ["-c", command])` from `node:child_process`.';

const describeVm = ({
  defaultSoftware = true,
  permissions,
}: NonNullable<AgentOsCodeModeConfig["vm"]>) => {
  const network = describeNetwork(permissions?.network);

  return {
    description: `The sandbox is a private Linux VM with Node.js modules, a file system${defaultSoftware ? ", shell commands" : ""} and Python. ${network}`,
    systemPrompt: `## Code Execution Environment

\`execute_typescript\` runs your code with Node.js in a private Linux VM. These notes replace the earlier note that the sandbox has no network access or file system:

- ${network}
- Load Node.js modules with \`await import("node:fs")\`. Static imports do not work.
- Read and write files in \`/workspace\`. Use absolute paths.${defaultSoftware ? shellNote : ""}
- Run Python with \`execFileSync("python3", ["-c", code])\` from \`node:child_process\`. It takes a few seconds to start, so prefer TypeScript for simple work.
- Each execution gets a new VM. Files from earlier executions are gone.
`,
  };
};

/**
 * Creates TanStack AI Code Mode with agentOS and tells the model what the VM
 * can do.
 *
 * @param config - The options of `createCodeMode` without `driver`, plus `logLevel` and `vm`.
 * @returns The result of `createCodeMode`.
 */
export const createAgentOsCodeMode: (
  config: AgentOsCodeModeConfig
) => CreateCodeModeResult = ({ logLevel, vm = {}, ...config }) => {
  const codeMode = createCodeMode({
    ...config,
    driver: createAgentOsIsolateDriver({ vm, ...(logLevel && { logLevel }) }),
  });

  const { description, systemPrompt } = describeVm(vm);

  const tool = {
    ...codeMode.tool,
    description: `${codeMode.tool.description} ${description}`,
  };

  return {
    ...codeMode,
    systemPrompt: `${codeMode.systemPrompt}\n${systemPrompt}`,
    tool,
    tools: codeMode.discoveryTool ? [tool, codeMode.discoveryTool] : [tool],
  };
};
