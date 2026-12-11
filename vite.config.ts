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

const nodeBuiltIns = {
  group: ["node:*", "node:*/**"],
  message: "Use the Effect equivalent of this Node.js built-in.",
};

const publicApiFiles = [
  "packages/isolate-agentos/src/code-mode.ts",
  "packages/isolate-agentos/src/isolate-driver.ts",
];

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
      { name: "app", specifier: "./lint/plugin.ts" },
      ...(antiSlop.jsPlugins ?? []),
      { name: "jsdoc-js", specifier: "eslint-plugin-jsdoc" },
      { name: "sonarjs", specifier: "eslint-plugin-sonarjs" },
      { name: "tsdoc", specifier: "eslint-plugin-tsdoc" },
      ...landmines.jsPlugins,
    ],
    overrides: [
      {
        excludeFiles: publicApiFiles,
        files: ["**/*.ts"],
        rules: { "jsdoc-js/require-jsdoc": "off" },
      },
      {
        files: ["lint/**", "packages/**", "vite.config.ts"],
        rules: {
          "no-restricted-imports": ["error", { patterns: [nodeBuiltIns] }],
        },
      },
      {
        files: ["packages/isolate-agentos/src/isolate-driver.ts"],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              patterns: [
                {
                  ...nodeBuiltIns,
                  group: [...nodeBuiltIns.group, "!node:util"],
                },
              ],
            },
          ],
        },
      },
    ],
    rules: {
      "app/safety-comments": "error",
      "landmines/no-comments": [
        "error",
        {
          allow: ["SAFETY"],
          publicApi: publicApiFiles.map(
            (file) => `/${file.replaceAll(".", "\\.")}$`
          ),
        },
      ],
    },
    options: {
      denyWarnings: true,
      typeAware: true,
      typeCheck: true,
    },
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
          "docker build --file packages/isolate-agentos/bench/Dockerfile --tag agentos-bench .",
          "docker run --rm --cpuset-cpus 0-3 --memory 4g agentos-bench",
        ],
      },
      changeset: { cache: false, command: "changeset" },
      spec: { cache: false, command: "spock spec/" },
      verify: {
        cache: false,
        command: [
          "vp check --continue-on-error",
          "vp run spec",
          "vp test",
          "vp run -r build",
          "fallow",
        ],
      },
      "version-packages": {
        cache: false,
        command: ["changeset version", "vp fmt packages"],
      },
    },
  },
  staged: {
    "*": "vp check --fix",
  },
  test: {
    include: ["packages/*/test/**/*.test.ts", "lint/*.test.ts"],
  },
});
