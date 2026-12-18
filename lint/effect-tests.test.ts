import { RuleTester } from "vite-plus/lint/plugins-dev";
import { describe, expect, it } from "vite-plus/test";

import { effectTestRules } from "./effect-tests.ts";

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
    code: inDescribe('it.live.only("t", () => Effect.void);'),
    messageId: "only",
    name: "it.live.only",
    rule: "no-focused-effect-tests",
  },
  {
    code: inDescribe('it.effect.only("t", () => Effect.void);'),
    messageId: "only",
    name: "it.effect.only",
    rule: "no-focused-effect-tests",
  },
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
      'it.live.each([1])("t %d", () => Effect.gen(function* t() { yield* Effect.void; flag && expect(flag).toBe(true); }));'
    ),
    messageId: "conditional",
    name: "an expect after && in it.live.each",
    rule: "no-conditional-effect-expect",
  },
  {
    code: inDescribe(
      'it.effect.prop("t", [], () => Effect.sync(() => { try { run(); } catch { expect(flag).toBe(true); } }));'
    ),
    messageId: "conditional",
    name: "an expect in a catch of it.effect.prop",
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
];

const valid: readonly Case[] = [
  {
    code: inDescribe('it.live("t", () => Effect.void);'),
    name: "it.live",
    rule: "no-focused-effect-tests",
  },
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
    code: inDescribe('it.live("t", () => Effect.void);'),
    name: "it.live in describe",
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
];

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
