import { defineRule } from "vite-plus/lint/plugins";
import type {
  Comment,
  Context,
  ESTree,
  Variable,
} from "vite-plus/lint/plugins";

const modules = new Map<string, readonly string[]>([
  ["effect", []],
  ["effect/Function", ["Function"]],
]);

const uncheckedConversions = new Set([
  "Function.cast",
  "Function.unsafeCoerce",
]);

const exportedName = (name: ESTree.ModuleExportName) =>
  name.type === "Literal" ? name.value : name.name;

const importedPath = (
  specifier: ESTree.ImportDeclarationSpecifier,
  base: readonly string[]
) => {
  if (specifier.type === "ImportSpecifier") {
    return [...base, exportedName(specifier.imported)];
  }

  return specifier.type === "ImportNamespaceSpecifier" ? base : undefined;
};

const staticMember = (node: ESTree.Node) => {
  const { parent } = node;

  return parent?.type === "MemberExpression" &&
    parent.object === node &&
    !parent.computed
    ? parent
    : undefined;
};

const conversionAt = (
  node: ESTree.Node,
  path: readonly string[]
): ESTree.Node | undefined => {
  if (uncheckedConversions.has(path.join("."))) {
    return node;
  }

  const member = staticMember(node);

  return member?.property.type === "Identifier" && path.length < 2
    ? conversionAt(member, [...path, member.property.name])
    : undefined;
};

const conversionsThrough = (
  variables: readonly Variable[],
  path: readonly string[]
) =>
  variables.flatMap(({ references }) =>
    references.flatMap(({ identifier }) => conversionAt(identifier, path) ?? [])
  );

const isSafetyComment = (comment: Comment) =>
  comment.type === "Line" && comment.value.trimStart().startsWith("SAFETY:");

const create = (context: Context) => {
  const { sourceCode } = context;

  const conversionsIn = (declaration: ESTree.ImportDeclaration) => {
    const base = modules.get(declaration.source.value);

    if (base === undefined || declaration.importKind === "type") {
      return [];
    }

    return declaration.specifiers.flatMap((specifier) => {
      const path = importedPath(specifier, base);

      return path === undefined
        ? []
        : conversionsThrough(sourceCode.getDeclaredVariables(specifier), path);
    });
  };

  const startsLine = (comment: Comment) =>
    sourceCode.lines[comment.loc.start.line - 1]
      ?.slice(0, comment.loc.start.column)
      .trim() === "";

  const check = (program: ESTree.Program) => {
    const conversions = program.body.flatMap((statement) =>
      statement.type === "ImportDeclaration" ? conversionsIn(statement) : []
    );

    const conversionLines = new Set(
      conversions.map((conversion) => conversion.loc.start.line)
    );

    const justifiedLines = new Set<number>();

    for (const comment of sourceCode.getAllComments()) {
      if (isSafetyComment(comment)) {
        const nextLine = comment.loc.end.line + 1;

        if (startsLine(comment) && conversionLines.has(nextLine)) {
          justifiedLines.add(nextLine);
        } else {
          context.report({ loc: comment.loc, messageId: "misplaced" });
        }
      }
    }

    for (const conversion of conversions) {
      if (!justifiedLines.has(conversion.loc.start.line)) {
        context.report({
          data: { conversion: sourceCode.getText(conversion) },
          messageId: "missing",
          node: conversion,
        });
      }
    }
  };

  return { "Program:exit": check };
};

export default defineRule({
  create,
  meta: {
    messages: {
      misplaced:
        "A `// SAFETY:` comment may only stand directly above an unchecked type conversion with effect's Function.cast or Function.unsafeCoerce. Move it there or delete it. Other explanations belong in the commit message.",
      missing:
        "`{{conversion}}` converts a type without checking it. Write a `// SAFETY:` comment on the line directly above that says why the value really has the target type.",
    },
    type: "problem",
  },
});
