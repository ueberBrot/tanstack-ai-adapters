import * as Predicate from "effect/Predicate";
import { defineRule } from "vite-plus/lint/plugins";
import type { Context, ESTree } from "vite-plus/lint/plugins";

const runners = new Set(["effect", "live"]);

const factories = new Set(["each", "for", "runIf", "skipIf"]);

const tables = new Set(["each", "for"]);

const called = "()";

const expectMatchers = new Set([undefined, "poll", "soft"]);

const chainOf = (node: ESTree.Node): readonly string[] => {
  if (node.type === "Identifier") {
    return [node.name];
  }

  if (node.type === "CallExpression") {
    return [...chainOf(node.callee), called];
  }

  return node.type === "MemberExpression" &&
    !node.computed &&
    node.property.type === "Identifier"
    ? [...chainOf(node.object), node.property.name]
    : [];
};

const registers = (chain: readonly string[]) =>
  chain.length > 0 && !factories.has(chain.at(-1) ?? "");

const isEffectTest = (call: ESTree.CallExpression) => {
  const chain = chainOf(call.callee);

  return chain[0] === "it" && runners.has(chain[1] ?? "") && registers(chain);
};

const isPlainTest = (call: ESTree.CallExpression) => {
  const chain = chainOf(call.callee);
  const isTestName = chain[0] === "it" || chain[0] === "test";

  return isTestName && !runners.has(chain[1] ?? "") && registers(chain);
};

const modifiersOf = (call: ESTree.CallExpression) =>
  chainOf(call.callee)
    .slice(2)
    .filter((name) => name !== called);

const isFactoryTest = (call: ESTree.CallExpression) =>
  isEffectTest(call) && chainOf(call.callee).includes(called);

const callOf = (node: ESTree.Node) => {
  const { parent } = node;

  return parent?.type === "CallExpression" &&
    parent.arguments.some((argument) => argument === node)
    ? parent
    : undefined;
};

const isFunction = (node: ESTree.Node) =>
  node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression";

const isLayerBlock = (chain: readonly string[]) => {
  const [root, member] = chain;

  return (
    chain.at(-1) === called &&
    (root === "layer" || (root === "it" && member === "layer"))
  );
};

const isDescribeBody = (node: ESTree.Node) => {
  const call = callOf(node);

  if (!isFunction(node) || call === undefined) {
    return false;
  }

  const chain = chainOf(call.callee);

  return chain[0] === "describe" || isLayerBlock(chain);
};

const blockOf = (node: ESTree.Node): ESTree.Node => {
  const { parent } = node;

  if (parent === null) {
    return node;
  }

  return isDescribeBody(parent) ? parent : blockOf(parent);
};

const insideDescribe = (node: ESTree.Node): boolean => {
  const { parent } = node;

  if (parent === null) {
    return false;
  }

  return isDescribeBody(parent) || insideDescribe(parent);
};

const staticTitle = (call: ESTree.CallExpression) => {
  const [title] = call.arguments;

  if (title?.type === "Literal" && Predicate.isString(title.value)) {
    return title.value;
  }

  return title?.type === "TemplateLiteral" && title.expressions.length === 0
    ? title.quasis.map(({ value }) => value.cooked ?? value.raw).join("")
    : undefined;
};

const isExpect = (call: ESTree.CallExpression) => {
  const [root, matcher, ...rest] = chainOf(call.callee);

  return root === "expect" && rest.length === 0 && expectMatchers.has(matcher);
};

const branches = (parent: ESTree.Node, child: ESTree.Node) => {
  if (
    parent.type === "IfStatement" ||
    parent.type === "ConditionalExpression"
  ) {
    return parent.test !== child;
  }

  if (parent.type === "SwitchStatement") {
    return parent.discriminant !== child;
  }

  if (parent.type === "LogicalExpression") {
    return parent.right === child;
  }

  return parent.type === "CatchClause";
};

const testOf = (node: ESTree.Node) => {
  const call = callOf(node);

  return call !== undefined && (isEffectTest(call) || isPlainTest(call))
    ? call
    : undefined;
};

const conditionalInEffectTest = (
  child: ESTree.Node,
  conditional: boolean
): boolean => {
  const { parent } = child;
  const test = testOf(child);

  if (test !== undefined) {
    return isEffectTest(test) && conditional && !isFunction(child);
  }

  return (
    parent !== null &&
    conditionalInEffectTest(parent, conditional || branches(parent, child))
  );
};

const isPropTest = (call: ESTree.CallExpression) =>
  isEffectTest(call) && modifiersOf(call).includes("prop");

const needsExpect = (call: ESTree.CallExpression) =>
  isFactoryTest(call) || isPropTest(call);

const enclosingCheckedTest = (
  node: ESTree.Node
): ESTree.CallExpression | undefined => {
  const test = testOf(node);

  if (test !== undefined) {
    return needsExpect(test) ? test : undefined;
  }

  return node.parent === null ? undefined : enclosingCheckedTest(node.parent);
};

const comparisons = new Set([
  "==",
  "===",
  "!=",
  "!==",
  "<",
  "<=",
  ">",
  ">=",
  "in",
  "instanceof",
]);

const predicates =
  /^(?:every|some|includes|has|equals|test|startsWith|endsWith|is[A-Z]\w*)$/u;

const isComparison = (node: ESTree.Node) =>
  node.type === "BinaryExpression" && comparisons.has(node.operator);

const isNegation = (node: ESTree.Node) =>
  node.type === "UnaryExpression" && node.operator === "!";

const isBooleanLiteral = (node: ESTree.Node) =>
  node.type === "Literal" && Predicate.isBoolean(node.value);

const isPredicateCall = (node: ESTree.Node) =>
  node.type === "CallExpression" &&
  predicates.test(chainOf(node.callee).at(-1) ?? "");

const booleanForms = [
  isComparison,
  isNegation,
  isBooleanLiteral,
  isPredicateCall,
];

const isBoolean = (node: ESTree.Node | null | undefined): boolean => {
  if (Predicate.isNullish(node)) {
    return false;
  }

  return node.type === "LogicalExpression"
    ? isBoolean(node.left) || isBoolean(node.right)
    : booleanForms.some((form) => form(node));
};

const resultOf = (node: ESTree.Node) => {
  if (node.type === "ReturnStatement") {
    return node.argument;
  }

  if (node.type === "ArrowFunctionExpression" && node.expression) {
    return node.body;
  }

  return node.type === "CallExpression" &&
    chainOf(node.callee).at(-1) === "succeed"
    ? node.arguments[0]
    : undefined;
};

const report = (context: Context, node: ESTree.Node, messageId: string) => {
  context.report({ messageId, node });
};

const modifierRule = (modifier: string, message: string) =>
  defineRule({
    create: (context) => {
      const check = (call: ESTree.CallExpression) => {
        if (isEffectTest(call) && modifiersOf(call).includes(modifier)) {
          report(context, call.callee, modifier);
        }
      };

      return { CallExpression: check };
    },
    meta: { messages: { [modifier]: message }, type: "problem" },
  });

const noDisabled = modifierRule(
  "skip",
  "Remove `.skip` from this Effect test, or delete the test: a skipped test proves nothing."
);

const isSingleTest = (call: ESTree.CallExpression) =>
  (isEffectTest(call) || isPlainTest(call)) &&
  !modifiersOf(call).some((name) => tables.has(name));

const singleTestTitle = (call: ESTree.CallExpression) =>
  isSingleTest(call) ? staticTitle(call) : undefined;

const noIdenticalTitle = defineRule({
  create: (context) => {
    const seen = new Map<ESTree.Node, Map<string, boolean>>();

    const check = (call: ESTree.CallExpression) => {
      const title = singleTestTitle(call);

      if (title === undefined) {
        return;
      }

      const block = blockOf(call);
      const titles = seen.get(block) ?? new Map<string, boolean>();
      const earlier = titles.get(title);
      const anEffectTest = earlier === true || isEffectTest(call);

      if (earlier !== undefined && anEffectTest) {
        report(context, call, "identical");
      }

      titles.set(title, anEffectTest);

      seen.set(block, titles);
    };

    return { CallExpression: check };
  },
  meta: {
    messages: {
      identical:
        "Another test of this describe block has this title. Give each test its own title, so a report names one test.",
    },
    type: "problem",
  },
});

const noConditionalExpect = defineRule({
  create: (context) => {
    const check = (call: ESTree.CallExpression) => {
      if (isExpect(call) && conditionalInEffectTest(call, false)) {
        report(context, call, "conditional");
      }
    };

    return { CallExpression: check };
  },
  meta: {
    messages: {
      conditional:
        "This expect in an Effect test runs only on one branch, so the test passes silently when the branch never runs. Assert on every path, or assert on the value that decides the branch.",
    },
    type: "problem",
  },
});

const requireDescribe = defineRule({
  create: (context) => {
    const check = (call: ESTree.CallExpression) => {
      if (isEffectTest(call) && !insideDescribe(call)) {
        report(context, call, "outside");
      }
    };

    return { CallExpression: check };
  },
  meta: {
    messages: {
      outside:
        "Put this Effect test inside a describe block, so the report groups it with the tests it belongs to.",
    },
    type: "suggestion",
  },
});

const expectInFactoryTests = defineRule({
  create: (context) => {
    const asserted = new Set<ESTree.Node>();

    const mark = (node: ESTree.Node) => {
      const test = enclosingCheckedTest(node);

      if (test !== undefined) {
        asserted.add(test);
      }
    };

    const enter = (call: ESTree.CallExpression) => {
      if (isExpect(call) || isBoolean(resultOf(call))) {
        mark(call);
      }
    };

    const result = (node: ESTree.Node) => {
      if (isBoolean(resultOf(node))) {
        mark(node);
      }
    };

    const exit = (call: ESTree.CallExpression) => {
      if (needsExpect(call) && !asserted.has(call)) {
        report(context, call, "noExpect");
      }
    };

    return {
      ArrowFunctionExpression: result,
      CallExpression: enter,
      "CallExpression:exit": exit,
      ReturnStatement: result,
    };
  },
  meta: {
    messages: {
      noExpect:
        "This Effect test has no expect, so it passes whatever the code does. Assert what it should prove, or in a property test return whether it holds.",
    },
    type: "problem",
  },
});

export const effectTestRules = {
  "expect-in-effect-tests": expectInFactoryTests,
  "no-conditional-effect-expect": noConditionalExpect,
  "no-disabled-effect-tests": noDisabled,
  "no-identical-effect-title": noIdenticalTitle,
  "require-describe-for-effect-tests": requireDescribe,
};
