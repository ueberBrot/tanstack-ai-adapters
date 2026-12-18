import type { IsolateDriver } from "@tanstack/ai-code-mode";

const nothingToRelease = async () => {
  await Promise.resolve();
};

export const drivers = {
  agentos: async () => {
    const { AgentOs } = await import("@rivet-dev/agentos");

    const { createAgentOsIsolateDriver } = await import("../src/index.ts");

    return {
      driver: createAgentOsIsolateDriver(),
      release: async () => {
        const sidecar = await AgentOs.getSharedSidecar();

        await sidecar.dispose();
      },
    };
  },
  node: async () => {
    const { createNodeIsolateDriver } =
      await import("@tanstack/ai-isolate-node");

    return { driver: createNodeIsolateDriver(), release: nothingToRelease };
  },
  quickjs: async () => {
    const { createQuickJSIsolateDriver } =
      await import("@tanstack/ai-isolate-quickjs");

    return { driver: createQuickJSIsolateDriver(), release: nothingToRelease };
  },
  quickjsBun: async () => {
    const { createQuickJSBunIsolateDriver } =
      await import("@tanstack/ai-isolate-quickjs-bun");

    return {
      driver: createQuickJSBunIsolateDriver(),
      release: nothingToRelease,
    };
  },
} satisfies Record<
  string,
  () => Promise<{
    readonly driver: IsolateDriver;
    readonly release: () => Promise<void>;
  }>
>;

export type DriverName = keyof typeof drivers;
