import landmines from "@interfere/landmines/configs/all.json" with { type: "json" };
import ultraciteFormat from "ultracite/oxfmt";
import antiSlop from "ultracite/oxlint/anti-slop";
import ultraciteCore from "ultracite/oxlint/core";
import { selectJsPlugins } from "ultracite/oxlint/js-plugins";
import ultraciteVitest from "ultracite/oxlint/vitest";
import { defineConfig } from "vite-plus";

const thirdPartySkills = [".agents/**", ".claude/**"];

const landminesRules = Object.fromEntries(
  Object.keys(landmines.rules).map((rule) => [rule, "error"] as const)
);

const qualityAndDocs = selectJsPlugins(["sonarjs", "tsdoc", "jsdoc-js"]);

export default defineConfig({
  fmt: {
    ...ultraciteFormat,
    ignorePatterns: [
      ...(ultraciteFormat.ignorePatterns ?? []),
      ...thirdPartySkills,
    ],
  },
  lint: {
    env: { node: true },
    extends: [
      ultraciteCore,
      ultraciteVitest,
      antiSlop,
      qualityAndDocs,
      { jsPlugins: landmines.jsPlugins, rules: landminesRules },
    ],
    ignorePatterns: [
      ...(ultraciteCore.ignorePatterns ?? []),
      ...thirdPartySkills,
    ],
    jsPlugins: [
      ...(antiSlop.jsPlugins ?? []),
      { name: "jsdoc-js", specifier: "eslint-plugin-jsdoc" },
      { name: "sonarjs", specifier: "eslint-plugin-sonarjs" },
      { name: "tsdoc", specifier: "eslint-plugin-tsdoc" },
      ...landmines.jsPlugins,
    ],
    options: {
      denyWarnings: true,
      typeAware: true,
      typeCheck: true,
    },
    overrides: [
      {
        files: ["test/**"],
        plugins: ["vitest"],
        rules: {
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
  run: {
    tasks: {
      bench: {
        cache: false,
        command: [
          "docker build --file bench/Dockerfile --tag agentos-bench .",
          "docker run --rm --cpuset-cpus 0-3 --memory 4g agentos-bench",
        ],
      },
      changeset: { cache: false, command: "changeset" },
      verify: {
        cache: false,
        command: [
          "vp check --continue-on-error",
          "vp test",
          "vp pack",
          "fallow",
        ],
      },
      "version-packages": {
        cache: false,
        command: ["changeset version", "vp fmt CHANGELOG.md package.json"],
      },
    },
  },
  staged: {
    "*": "vp check --fix",
  },
  test: {
    include: ["test/**/*.test.ts"],
  },
});
