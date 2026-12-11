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

const platformBuiltins = [
  "child_process",
  "crypto",
  "fs",
  "http",
  "https",
  "net",
  "path",
  "tls",
].flatMap((name) => [`node:${name}`, `node:${name}/*`]);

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
    overrides: [
      {
        files: ["packages/*/src/**"],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              patterns: [
                {
                  group: platformBuiltins,
                  message:
                    "Use the Effect API, or put the Node.js built-in in this package's src/platform/ folder.",
                },
              ],
            },
          ],
        },
      },
      {
        files: ["packages/*/src/platform/**"],
        rules: { "no-restricted-imports": "error" },
      },
    ],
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
      "check-dependencies": {
        cache: false,
        command: "vpx ./check-dependencies.ts",
      },
      spec: { cache: false, command: "spock spec/" },
      verify: {
        cache: false,
        command: [
          "vp check --continue-on-error",
          "vp run spec",
          "vp run check-dependencies",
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
    include: ["packages/*/test/**/*.test.ts"],
  },
});
