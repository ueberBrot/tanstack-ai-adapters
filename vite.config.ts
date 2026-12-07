import ultraciteFormat from "ultracite/oxfmt";
import antiSlop from "ultracite/oxlint/anti-slop";
import ultraciteCore from "ultracite/oxlint/core";
import ultraciteVitest from "ultracite/oxlint/vitest";
import { defineConfig } from "vite-plus";

// Installed agent skills are third-party code, so the toolchain leaves them alone.
const agentFiles = [".agents/**", ".claude/**"];

export default defineConfig({
  fmt: {
    ...ultraciteFormat,
    ignorePatterns: [...(ultraciteFormat.ignorePatterns ?? []), ...agentFiles],
  },
  lint: {
    env: { node: true },
    extends: [ultraciteCore, ultraciteVitest, antiSlop],
    ignorePatterns: [...(ultraciteCore.ignorePatterns ?? []), ...agentFiles],
    jsPlugins: antiSlop.jsPlugins ?? [],
    options: {
      denyWarnings: true,
      typeAware: true,
      typeCheck: true,
    },
    overrides: [
      {
        files: ["tests/**"],
        plugins: ["eslint", "typescript", "vitest"],
        rules: {
          // Fake tools are async to match the interface, but have nothing to await.
          "eslint/require-await": "off",
          "typescript/require-await": "off",
          "vitest/no-standalone-expect": [
            "error",
            { additionalTestBlockFunctions: ["propertyIt.prop"] },
          ],
        },
      },
    ],
  },
  pack: {
    attw: { level: "error", profile: "esm-only" },
    dts: { generator: "tsrs" },
    exports: true,
    publint: { level: "error", strict: true },
  },
  staged: {
    "*": "vp check --fix",
  },
  test: {
    include: ["tests/**/*.test.ts"],
  },
});
