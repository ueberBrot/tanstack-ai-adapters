import { RuleTester } from "vite-plus/lint/plugins-dev";
import { describe, expect, it } from "vite-plus/test";

import noArrayForEach from "./no-array-for-each.ts";

const errors = [{ messageId: "forEach" }];

const tester = new RuleTester({
  languageOptions: { parserOptions: { lang: "ts" }, sourceType: "module" },
});

const invalid = [
  { code: "values.forEach(run);", name: "forEach of an array" },
  { code: "values?.forEach(run);", name: "an optional call" },
  { code: 'values["forEach"](run);', name: "a computed name" },
  { code: "(values.forEach!)(run);", name: "a call behind a type assertion" },
  {
    code: "Array.prototype.forEach.call(values, run);",
    name: "forEach through call()",
  },
  {
    code: "[1, 2].map(double).forEach(run);",
    name: "forEach at the end of a chain",
  },
  {
    code: "const Effect = [1, 2];\nEffect.forEach(run);",
    name: "a local value with the name Effect",
  },
  {
    code: 'import * as Effect from "effect/Effect";\nconst all = (Effect: number[]) => Effect.forEach(run);',
    name: "a parameter that shadows the import",
  },
  {
    code: 'import * as Arr from "effect/Array";\nArr.forEach(values, run);',
    name: "forEach of another effect module",
  },
  {
    code: 'import * as Effect from "./effect.ts";\nEffect.forEach(values, run);',
    name: "a module of our own with the name Effect",
  },
].map((test) => ({ ...test, errors }));

const valid = [
  {
    code: 'import * as Effect from "effect/Effect";\nconst all = Effect.forEach(values, run, { discard: true });',
    name: "Effect.forEach",
  },
  {
    code: 'import * as Effect from "effect/Effect";\nimport { pipe } from "effect/Function";\nconst all = pipe(values, Effect.forEach(run));',
    name: "Effect.forEach in a pipe",
  },
  {
    code: 'const all = () => Fx.forEach(values, run);\nimport * as Fx from "effect/Effect";',
    name: "Effect under another name, imported below",
  },
  { code: "for (const value of values) { run(value); }", name: "a loop" },
];

describe("no-array-for-each", () => {
  it.each(invalid)("reports $name", (test) => {
    expect(() => {
      tester.run("no-array-for-each", noArrayForEach, {
        invalid: [test],
        valid: [],
      });
    }).not.toThrow();
  });

  it.each(valid)("accepts $name", (test) => {
    expect(() => {
      tester.run("no-array-for-each", noArrayForEach, {
        invalid: [],
        valid: [test],
      });
    }).not.toThrow();
  });
});
