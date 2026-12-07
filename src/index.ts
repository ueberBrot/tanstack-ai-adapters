import type { IsolateDriver } from "@tanstack/ai-code-mode";

/** Creates a TanStack AI Code Mode driver that runs code in agentOS. */
export const createAgentOsIsolateDriver: () => IsolateDriver = () => {
  throw new Error("The agentOS driver is not implemented yet.");
};
