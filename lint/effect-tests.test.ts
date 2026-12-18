import { RuleTester as ESLintRuleTester } from "eslint";
import { RuleTester } from "vite-plus/lint/plugins-dev";
import { describe, expect, it } from "vite-plus/test";

import { effectTestRules } from "./effect-tests.ts";
import sonarjs from "./sonarjs.ts";

const tester = new RuleTester({
  languageOptions: { parserOptions: { lang: "ts" }, sourceType: "module" },
});

type RuleName = keyof typeof effectTestRules;

interface Case {
  readonly code: string;
  readonly name: string;
  readonly rule: RuleName;
}

const inDescribe = (body: string) => `describe("tests", () => {\n${body}\n});`;

const invalid: readonly (Case & { readonly messageId: string })[] = [
  {
    code: inDescribe('it.live.skip("t", () => Effect.void);'),
    messageId: "skip",
    name: "it.live.skip",
    rule: "no-disabled-effect-tests",
  },
  {
    code: inDescribe('it.effect.skip("t", () => Effect.void);'),
    messageId: "skip",
    name: "it.effect.skip",
    rule: "no-disabled-effect-tests",
  },
  {
    code: inDescribe(
      'it.live("t", () => Effect.void);\nit.live("t", () => Effect.void);'
    ),
    messageId: "identical",
    name: "two it.live with one title",
    rule: "no-identical-effect-title",
  },
  {
    code: inDescribe(
      'it("t", () => {});\nit.live.skipIf(flag)("t", () => Effect.void);'
    ),
    messageId: "identical",
    name: "it and it.live.skipIf with one title",
    rule: "no-identical-effect-title",
  },
  {
    code: inDescribe(
      'it.live("t", Effect.fnUntraced(function* t() { if (flag) { expect(flag).toBe(true); } }));'
    ),
    messageId: "conditional",
    name: "an expect in an if of Effect.fnUntraced",
    rule: "no-conditional-effect-expect",
  },
  {
    code: inDescribe(
      'it.live.each([1])("t %d", Effect.fnUntraced(function* t() { yield* Effect.void; flag && expect(flag).toBe(true); }));'
    ),
    messageId: "conditional",
    name: "an expect after && in it.live.each",
    rule: "no-conditional-effect-expect",
  },
  {
    code: inDescribe(
      'it.effect.prop("t", [], Effect.fn("t")(function* t() { yield* Effect.void; return flag ? expect(flag).toBe(true) : true; }));'
    ),
    messageId: "conditional",
    name: "an expect in a ternary of it.effect.prop",
    rule: "no-conditional-effect-expect",
  },
  {
    code: 'it.live("t", () => Effect.void);',
    messageId: "outside",
    name: "it.live outside describe",
    rule: "require-describe-for-effect-tests",
  },
  {
    code: inDescribe('it.live.each([1, 2])("t %d", () => Effect.void);'),
    messageId: "noExpect",
    name: "it.live.each without expect",
    rule: "expect-in-effect-tests",
  },
  {
    code: inDescribe('it.live.skipIf(flag)("t", () => Effect.void);'),
    messageId: "noExpect",
    name: "it.live.skipIf without expect",
    rule: "expect-in-effect-tests",
  },
  {
    code: inDescribe('it.effect.runIf(flag)("t", () => Effect.void);'),
    messageId: "noExpect",
    name: "it.effect.runIf without expect",
    rule: "expect-in-effect-tests",
  },
  {
    code: inDescribe('it.effect.prop("t", [], () => Effect.void);'),
    messageId: "noExpect",
    name: "it.effect.prop without expect or result",
    rule: "expect-in-effect-tests",
  },
  {
    code: inDescribe(
      'it.live.prop("t", [], ([n]) => Effect.gen(function* t() { yield* Effect.log(n); }));'
    ),
    messageId: "noExpect",
    name: "it.live.prop without expect or result",
    rule: "expect-in-effect-tests",
  },
];

const valid: readonly Case[] = [
  {
    code: inDescribe('it.live.skipIf(flag)("t", () => Effect.void);'),
    name: "it.live.skipIf",
    rule: "no-disabled-effect-tests",
  },
  {
    code: inDescribe(
      'it("t", () => {});\ndescribe("inner", () => { it.live("t", () => Effect.void); });'
    ),
    name: "one title in two describe blocks",
    rule: "no-identical-effect-title",
  },
  {
    code: inDescribe(
      'it.live.each([1, 2])("t %d", () => Effect.void);\nit.live.each([3])("t %d", () => Effect.void);'
    ),
    name: "two tables with one title template",
    rule: "no-identical-effect-title",
  },
  {
    code: inDescribe(
      'it.live("t", Effect.fnUntraced(function* t() { const value = flag ? 1 : 2; expect(value).toBe(1); }));'
    ),
    name: "an expect after a condition",
    rule: "no-conditional-effect-expect",
  },
  {
    code: inDescribe(
      'it("t", () => { if (flag) { expect(flag).toBe(true); } });'
    ),
    name: "a plain test, which vitest/no-conditional-expect checks",
    rule: "no-conditional-effect-expect",
  },
  {
    code: inDescribe(
      'it.live("t", () => Effect.gen(function* t() { yield* Effect.void; if (flag) { expect(flag).toBe(true); } }));'
    ),
    name: "an expect in an if of a test function, which landmines/no-conditional-expect checks",
    rule: "no-conditional-effect-expect",
  },
  {
    code: inDescribe(
      'it.effect.prop("t", [], () => Effect.sync(() => { try { run(); } catch { expect(flag).toBe(true); } }));'
    ),
    name: "an expect in a catch of a test function, which landmines/no-conditional-expect checks",
    rule: "no-conditional-effect-expect",
  },
  {
    code: inDescribe('it.live("t", () => Effect.void);'),
    name: "it.live in describe",
    rule: "require-describe-for-effect-tests",
  },
  {
    code: 'layer(Layer.empty)("tests", (it) => { it.effect("t", () => Effect.void); });',
    name: "it.effect in a named layer block",
    rule: "require-describe-for-effect-tests",
  },
  {
    code: 'layer(Layer.empty)((it) => { it.live("t", () => Effect.void); });',
    name: "it.live in a layer block without a name",
    rule: "require-describe-for-effect-tests",
  },
  {
    code: 'it.layer(Layer.empty)("tests", (it) => { it.effect("t", () => Effect.void); });',
    name: "it.effect in an it.layer block",
    rule: "require-describe-for-effect-tests",
  },
  {
    code: inDescribe(
      'it.live.each([1])("t %d", (n) => Effect.sync(() => { expect(n).toBe(1); }));'
    ),
    name: "it.live.each with expect",
    rule: "expect-in-effect-tests",
  },
  {
    code: inDescribe(
      'it.live.skipIf(flag)("t", Effect.fnUntraced(function* t() { expect(yield* Effect.succeed(1)).toBe(1); }));'
    ),
    name: "it.live.skipIf with expect",
    rule: "expect-in-effect-tests",
  },
  {
    code: inDescribe(
      'it.effect.prop("t", [], ([n]) => Effect.sync(() => { expect(n).toBe(n); }));'
    ),
    name: "it.effect.prop with expect",
    rule: "expect-in-effect-tests",
  },
  {
    code: inDescribe(
      'it.effect.prop("t", [], ([xs]) => Effect.succeed(xs).pipe(Effect.map((held) => held.every(Boolean))));'
    ),
    name: "it.effect.prop whose effect results in a predicate",
    rule: "expect-in-effect-tests",
  },
  {
    code: inDescribe(
      'it.live.prop("t", [], ([n]) => Effect.gen(function* t() { const m = yield* Effect.succeed(n); return m === n; }));'
    ),
    name: "it.live.prop whose generator returns a comparison",
    rule: "expect-in-effect-tests",
  },
  {
    code: inDescribe('it.live.prop("t", [], ([n]) => Effect.succeed(n >= 0));'),
    name: "it.live.prop that succeeds with a comparison",
    rule: "expect-in-effect-tests",
  },
];

const runnerOnly = [
  {
    code: inDescribe('it.live.only("t", () => Effect.void);'),
    name: "it.live.only",
  },
  {
    code: inDescribe('it.effect.only("t", () => Effect.void);'),
    name: "it.effect.only",
  },
];

describe("the sonarjs rule for exclusive tests", () => {
  const eslint = new ESLintRuleTester();

  const rule = sonarjs.rules["no-exclusive-tests"];

  it.each(runnerOnly)("reports $name", ({ code, name }) => {
    expect(() => {
      eslint.run("no-exclusive-tests", rule, {
        invalid: [
          {
            code,
            name,
            errors: [
              {
                messageId: "issue",
                suggestions: [
                  { messageId: "quickfix", output: code.replace(".only", "") },
                ],
              },
            ],
          },
        ],
        valid: [],
      });
    }).not.toThrow();
  });

  it("accepts it.live", () => {
    expect(() => {
      eslint.run("no-exclusive-tests", rule, {
        invalid: [],
        valid: [
          {
            code: inDescribe('it.live("t", () => Effect.void);'),
            name: "it.live",
          },
        ],
      });
    }).not.toThrow();
  });
});

describe("the rules for Effect tests", () => {
  it.each(invalid)("$rule reports $name", ({ code, messageId, name, rule }) => {
    expect(() => {
      tester.run(rule, effectTestRules[rule], {
        invalid: [{ code, name, errors: [{ messageId }] }],
        valid: [],
      });
    }).not.toThrow();
  });

  it.each(valid)("$rule accepts $name", ({ code, name, rule }) => {
    expect(() => {
      tester.run(rule, effectTestRules[rule], {
        invalid: [],
        valid: [{ code, name }],
      });
    }).not.toThrow();
  });
});
