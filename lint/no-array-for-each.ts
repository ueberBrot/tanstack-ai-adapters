import { defineRule } from "vite-plus/lint/plugins";
import type { Context, ESTree } from "vite-plus/lint/plugins";

const isForEach = ({ computed, property }: ESTree.MemberExpression) =>
  computed
    ? property.type === "Literal" && property.value === "forEach"
    : property.type === "Identifier" && property.name === "forEach";

const create = (context: Context) => {
  const { sourceCode } = context;

  const effect = new Set<ESTree.Node>();

  const findEffect = (program: ESTree.Program) => {
    const references = program.body
      .filter((statement) => statement.type === "ImportDeclaration")
      .filter(({ source }) => source.value === "effect/Effect")
      .flatMap(({ specifiers }) => specifiers)
      .filter(({ type }) => type === "ImportNamespaceSpecifier")
      .flatMap((specifier) => sourceCode.getDeclaredVariables(specifier))
      .flatMap((variable) => variable.references);

    for (const { identifier } of references) {
      effect.add(identifier);
    }
  };

  const check = ({ callee }: ESTree.CallExpression) => {
    if (
      callee.type === "MemberExpression" &&
      isForEach(callee) &&
      !effect.has(callee.object)
    ) {
      context.report({ messageId: "forEach", node: callee.property });
    }
  };

  return { CallExpression: check, Program: findEffect };
};

export default defineRule({
  create,
  meta: {
    messages: {
      forEach:
        "Do not use `Array#forEach`. Write a `for…of` loop, or `Effect.forEach` from effect/Effect when the body is an effect.",
    },
    type: "suggestion",
  },
});
