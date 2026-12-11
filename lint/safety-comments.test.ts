import { RuleTester } from "vite-plus/lint/plugins-dev";
import { describe, expect, it } from "vite-plus/test";

import safetyComments from "./safety-comments.ts";

const missing = (conversion: string) =>
  `\`${conversion}\` converts a type without checking it. Write a \`// SAFETY:\` comment on the line directly above that says why the value really has the target type.`;

const misplaced = { messageId: "misplaced" };

const tester = new RuleTester({
  languageOptions: { parserOptions: { lang: "ts" }, sourceType: "module" },
});

const invalid = [
  {
    code: 'import { Function as Fn } from "effect";\nconst row = Fn.cast<unknown, string>(value);',
    errors: [{ line: 2, message: missing("Fn.cast") }],
    name: "a cast without a SAFETY comment",
  },
  {
    code: 'import { cast as coerce } from "effect/Function";\nconst row = coerce(value);',
    errors: [{ line: 2, message: missing("coerce") }],
    name: "a renamed named import of cast",
  },
  {
    code: 'import * as Fn from "effect/Function";\nconst rows = values.map(Fn.cast);',
    errors: [{ line: 2, message: missing("Fn.cast") }],
    name: "a cast passed on without a call",
  },
  {
    code: 'import { Function as Fn } from "effect";\n// SAFETY: the rows come from our own table.\n\nconst row = Fn.cast(value);',
    errors: [misplaced, { line: 4, message: missing("Fn.cast") }],
    name: "a SAFETY comment with a blank line before the cast",
  },
  {
    code: 'import { Function as Fn } from "effect";\nrun(); // SAFETY: the rows come from our own table.\nconst row = Fn.cast(value);',
    errors: [misplaced, { line: 3, message: missing("Fn.cast") }],
    name: "a SAFETY comment behind code on the line above",
  },
  {
    code: "// SAFETY: the id is never empty.\nconst id = ids[0];",
    errors: [{ line: 1, messageId: "misplaced" }],
    name: "a SAFETY comment above ordinary code",
  },
  {
    code: 'import { cast } from "./cast.ts";\n// SAFETY: the rows come from our own table.\nconst row = cast(value);',
    errors: [misplaced],
    name: "a SAFETY comment above a cast that is not effect's",
  },
  {
    code: 'import { Function as Fn } from "effect";\n// SAFETY: the rows come from our own table.\nconst row = Fn.identity(value);',
    errors: [misplaced],
    name: "a SAFETY comment above another Function helper",
  },
  {
    code: 'import { Function } from "effect";\n// SAFETY: the rows come from our own table.\nconst row = Function.unsafeCoerce(value);',
    errors: [misplaced],
    name: "a SAFETY comment above a helper effect does not export",
  },
];

const valid = [
  {
    code: 'import { Function as Fn } from "effect";\nconst adapter = {\n  // SAFETY: the caller names the row type, and the factory builds that row.\n  ...Fn.cast<Typed, ByCaller>(typed),\n};',
    name: "a SAFETY comment directly above a cast inside an object",
  },
  {
    code: 'import { Function } from "effect";\n// SAFETY: the rows come from our own table.\nconst row = Function.cast(value);',
    name: "Function imported under its own name",
  },
  {
    code: 'import * as Effect from "effect";\n// SAFETY: the rows come from our own table.\nconst row = Effect.Function.cast(value);',
    name: "the effect namespace",
  },
  {
    code: 'import { cast } from "effect/Function";\n// SAFETY: the rows come from our own table.\nconst row = cast(value);',
    name: "a named import from effect/Function",
  },
  {
    code: 'import { Function as Fn } from "effect";\nconst rows = (Fn: Rows) => Fn.cast(value);',
    name: "a local name that shadows the import",
  },
  {
    code: 'import { Function as Fn } from "effect";\nconst done = Fn.constVoid;',
    name: "other Function helpers",
  },
];

describe("safety-comments", () => {
  it.each(invalid)("reports $name", (test) => {
    expect(() => {
      tester.run("safety-comments", safetyComments, {
        invalid: [test],
        valid: [],
      });
    }).not.toThrow();
  });

  it.each(valid)("accepts $name", (test) => {
    expect(() => {
      tester.run("safety-comments", safetyComments, {
        invalid: [],
        valid: [test],
      });
    }).not.toThrow();
  });
});
