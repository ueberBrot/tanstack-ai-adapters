import type { IsolateDriver } from "@tanstack/ai-code-mode";
import * as Effect from "effect/Effect";

export const drivers = {
  agentos: async () => {
    const { AgentOs } = await import("@rivet-dev/agentos");

    const { createAgentOsIsolateDriver } = await import("../src/index.ts");

    return {
      driver: createAgentOsIsolateDriver(),
      release: Effect.promise(async () => {
        const sidecar = await AgentOs.getSharedSidecar();

        await sidecar.dispose();
      }),
    };
  },
  node: async () => {
    const { createNodeIsolateDriver } =
      await import("@tanstack/ai-isolate-node");

    return { driver: createNodeIsolateDriver(), release: Effect.void };
  },
  quickjs: async () => {
    const { createQuickJSIsolateDriver } =
      await import("@tanstack/ai-isolate-quickjs");

    return { driver: createQuickJSIsolateDriver(), release: Effect.void };
  },
  quickjsBun: async () => {
    const { createQuickJSBunIsolateDriver } =
      await import("@tanstack/ai-isolate-quickjs-bun");

    return {
      driver: createQuickJSBunIsolateDriver(),
      release: Effect.void,
    };
  },
} satisfies Record<
  string,
  () => Promise<{
    readonly driver: IsolateDriver;
    readonly release: Effect.Effect<void>;
  }>
>;

export type DriverName = keyof typeof drivers;
