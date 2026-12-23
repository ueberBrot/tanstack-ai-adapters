import landmines from "@interfere/landmines/configs/all.json" with { type: "json" };
import ultraciteFormat from "ultracite/oxfmt";
import antiSlop from "ultracite/oxlint/anti-slop";
import ultraciteCore from "ultracite/oxlint/core";
import { selectJsPlugins } from "ultracite/oxlint/js-plugins";
import ultraciteVitest from "ultracite/oxlint/vitest";
import { configDefaults, defineConfig } from "vite-plus";

const thirdPartySkills = [".agents/**", ".claude/**"];

const landminesRules = Object.fromEntries(
  Object.keys(landmines.rules).map((rule) => [rule, "error"] as const)
);

const childMessage =
  "Use only the Node APIs allowed for this helper. Keep the Effect runtime out of the child bundle.";

const nodeBuiltIns = (message: string, ...allowed: string[]) => ({
  patterns: [
    {
      group: ["node:*", ...allowed.map((name) => `!node:${name}`), "node:*/**"],
      message,
    },
  ],
});

const buffer = "Use effect/Bytes, TextEncoder or TextDecoder.";

const stdio = ["argv", "stderr", "stdin", "stdout"].map((property) => ({
  message: "Use the Stdio service from effect/Stdio.",
  object: "process",
  property,
}));

const hostGlobals = [
  ...stdio,
  { message: buffer, object: "globalThis", property: "Buffer" },
  {
    message: "Name `process` directly, so the lint sees which part you use.",
    object: "globalThis",
    property: "process",
  },
];

const processEnv = {
  message: "Read the environment with effect/Config.",
  object: "process",
  property: "env",
};

const childGlobals = [...hostGlobals, processEnv].map((rule) => ({
  ...rule,
  message: childMessage,
}));

const processEnvWriters = [
  "packages/isolate-agentos/src/isolate-driver.ts",
  "packages/isolate-agentos/test/escape-attempts.test.ts",
];

const publicApiFiles = [
  "packages/isolate-agentos/src/code-mode.ts",
  "packages/isolate-agentos/src/isolate-driver.ts",
  "packages/sandbox-native/src/Bubblewrap.ts",
  "packages/sandbox-native/src/Seatbelt.ts",
  "packages/sandbox-native/src/bubblewrap/BubblewrapOptions.ts",
  "packages/sandbox-native/src/net/BlockedRequest.ts",
  "packages/sandbox-native/src/net/policy/Hosts.ts",
  "packages/sandbox-native/src/platform/UnavailableError.ts",
  "packages/sandbox-native/src/seatbelt/SeatbeltOptions.ts",
];

const effectRunners = (modifiers: readonly string[]) =>
  ["effect", "live"].flatMap((runner) =>
    modifiers.map((modifier) => `it.${runner}${modifier}`)
  );

const effectTestBlocks = effectRunners([
  "",
  ".each",
  ".fails",
  ".only",
  ".prop",
  ".runIf",
  ".skip",
  ".skipIf",
]);

const quality = { ...selectJsPlugins(["sonarjs", "tsdoc"]), jsPlugins: [] };

const publicApiDocs = selectJsPlugins(["jsdoc-js", "tsdoc"]).overrides.map(
  (override) => ({ ...override, files: publicApiFiles })
);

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
      quality,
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
      { name: "sonarjs", specifier: "./lint/sonarjs.ts" },
      { name: "tsdoc", specifier: "eslint-plugin-tsdoc" },
      ...landmines.jsPlugins,
    ],
    overrides: [
      ...publicApiDocs,
      {
        files: ["lint/**", "packages/**", "programs/**", "vite.config.ts"],
        rules: {
          "no-restricted-globals": [
            "error",
            { message: buffer, name: "Buffer" },
          ],
          "no-restricted-imports": [
            "error",
            nodeBuiltIns("Use the Effect equivalent of this Node.js built-in."),
          ],
          "no-restricted-properties": ["error", ...hostGlobals, processEnv],
        },
      },
      {
        files: ["programs/bubblewrap/**"],
        rules: {
          "no-restricted-globals": [
            "error",
            { message: childMessage, name: "Buffer" },
          ],
          "no-restricted-imports": ["error", nodeBuiltIns(childMessage)],
          "no-restricted-properties": ["error", ...childGlobals],
        },
      },
      {
        files: [
          "programs/bubblewrap/folders.ts",
          "programs/bubblewrap/relay.ts",
        ],
        rules: {
          "no-restricted-properties": [
            "error",
            ...childGlobals.filter(({ property }) => property !== "argv"),
          ],
        },
      },
      {
        files: ["programs/bubblewrap/folders.ts"],
        rules: {
          "no-restricted-imports": [
            "error",
            nodeBuiltIns(childMessage, "fs", "path", "process"),
          ],
        },
      },
      {
        files: ["programs/bubblewrap/relay.ts"],
        rules: {
          "no-restricted-imports": [
            "error",
            nodeBuiltIns(childMessage, "buffer", "fs", "net", "process"),
          ],
        },
      },
      {
        files: [
          "programs/bubblewrap/reports.ts",
          "programs/bubblewrap/watcher.ts",
        ],
        rules: {
          "no-restricted-imports": ["error", nodeBuiltIns(childMessage, "fs")],
        },
      },
      {
        files: ["packages/**"],
        rules: {
          "landmines/colocated-tests": "off",
          "landmines/test-dir-only-cross-functional": "off",
          "unicorn/filename-case": [
            "error",
            { cases: { camelCase: true, kebabCase: true, pascalCase: true } },
          ],
        },
      },
      {
        files: ultraciteVitest.overrides?.flatMap(({ files }) => files) ?? [],
        plugins: ["vitest"],
        rules: {
          "app/expect-in-effect-tests": "error",
          "app/no-conditional-effect-expect": "error",
          "app/no-disabled-effect-tests": "error",
          "app/no-identical-effect-title": "error",
          "app/require-describe-for-effect-tests": "error",
          "vitest/expect-expect": [
            "error",
            {
              additionalTestBlockFunctions: effectRunners([
                "",
                ".fails",
                ".only",
                ".skip",
              ]),
            },
          ],
          "vitest/no-standalone-expect": [
            "error",
            { additionalTestBlockFunctions: effectTestBlocks },
          ],
        },
      },
      {
        files: processEnvWriters,
        rules: { "no-restricted-properties": ["error", ...hostGlobals] },
      },
    ],
    rules: {
      "app/no-array-for-each": "error",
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
      "typescript/consistent-type-assertions": [
        "error",
        { assertionStyle: "never" },
      ],
      "typescript/no-unnecessary-type-assertion": [
        "error",
        { checkLiteralConstAssertions: true },
      ],
      "unicorn/no-array-for-each": "off",
    },
    options: {
      denyWarnings: true,
      typeAware: true,
      typeCheck: true,
    },
  },
  pack: {
    hooks: {
      "build:prepare": async ({ options }) => {
        if (options.pkg?.name === "@ueberbrot/tanstack-ai-sandbox-native") {
          const { default: buildPrograms } =
            await import("./programs/build.ts");

          await buildPrograms();
        }
      },
    },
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
          "semguard check",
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
    globalSetup: ["./programs/build.ts"],
    include: ["packages/*/test/**/*.test.ts", "lint/*.test.ts"],
    exclude: [...configDefaults.exclude, "packages/isolate-agentos/test/**"],
    maxConcurrency: 2,
    maxWorkers: "50%",
  },
});
