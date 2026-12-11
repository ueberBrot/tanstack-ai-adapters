import type { IsolateDriver } from "@tanstack/ai-code-mode";

export const drivers = {
  agentos: async () => {
    const { createAgentOsIsolateDriver } = await import("../src/index.ts");

    return createAgentOsIsolateDriver();
  },
  node: async () => {
    const { createNodeIsolateDriver } =
      await import("@tanstack/ai-isolate-node");

    return createNodeIsolateDriver();
  },
  quickjs: async () => {
    const { createQuickJSIsolateDriver } =
      await import("@tanstack/ai-isolate-quickjs");

    return createQuickJSIsolateDriver();
  },
  quickjsBun: async () => {
    const { createQuickJSBunIsolateDriver } =
      await import("@tanstack/ai-isolate-quickjs-bun");

    return createQuickJSBunIsolateDriver();
  },
} satisfies Record<string, () => Promise<IsolateDriver>>;

/** The name of a driver in {@link drivers}. */
export type DriverName = keyof typeof drivers;
