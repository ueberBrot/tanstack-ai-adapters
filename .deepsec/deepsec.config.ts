import { defineConfig } from "deepsec/config";
import { generatedMatchersPlugin } from "./generated-matchers.js";
import { sandboxBoundary } from "./matchers/sandbox-boundary.js";

export default defineConfig({
  ai: { mode: "local", provider: "local" },
  defaultAgent: "claude",
  defaultModel: "claude-opus-5-6",
  defaultThinkingLevel: "high",
  projects: [
    {
      id: "tanstack-ai-adapters",
      root: "..",
      githubUrl: "https://github.com/ueberBrot/tanstack-ai-adapters/blob/main",
      priorityPaths: ["packages/sandbox-native/src/", "programs/"],
    },
    // <deepsec:projects-insert-above>
  ],
  plugins: [
    generatedMatchersPlugin,
    { name: "sandbox-native-matchers", matchers: [sandboxBoundary] },
  ],
});
