import { regexMatcher, type MatcherPlugin } from "deepsec/config";

const slug = "sandbox-boundary";

export const sandboxBoundary: MatcherPlugin = {
  slug,
  description:
    "Every file that holds the boundary between a sandboxed command and the host",
  noiseTier: "noisy",
  filePatterns: [
    "packages/sandbox-native/src/**/*.ts",
    "programs/bubblewrap/**/*.ts",
  ],
  examples: ['import * as Effect from "effect/Effect";', "export const at = 1;"],
  match: (content) =>
    regexMatcher(
      slug,
      [{ regex: /^(?:const|export|import)\b/, label: "sandbox module" }],
      content
    ).slice(0, 1),
};
