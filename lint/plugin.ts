import { effectTestRules } from "./effect-tests.ts";
import noArrayForEach from "./no-array-for-each.ts";
import safetyComments from "./safety-comments.ts";

export default {
  meta: { name: "app" },
  rules: {
    ...effectTestRules,
    "no-array-for-each": noArrayForEach,
    "safety-comments": safetyComments,
  },
};
