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

const isDescribeBody = (node: ESTree.Node) => {
  const call = callOf(node);

  return (
    isFunction(node) &&
    call !== undefined &&
    chainOf(call.callee)[0] === "describe"
  );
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
    return isEffectTest(test) && conditional;
  }

  return (
    parent !== null &&
    conditionalInEffectTest(parent, conditional || branches(parent, child))
  );
};

const enclosingFactoryTest = (
  node: ESTree.Node
): ESTree.CallExpression | undefined => {
  const test = testOf(node);

  if (test !== undefined) {
    return isFactoryTest(test) ? test : undefined;
  }

  return node.parent === null ? undefined : enclosingFactoryTest(node.parent);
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

const noFocused = modifierRule(
  "only",
  "Remove `.only` from this Effect test: it runs this test alone and skips every other test of the file."
);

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

    const enter = (call: ESTree.CallExpression) => {
      const test = isExpect(call) ? enclosingFactoryTest(call) : undefined;

      if (test !== undefined) {
        asserted.add(test);
      }
    };

    const exit = (call: ESTree.CallExpression) => {
      if (isFactoryTest(call) && !asserted.has(call)) {
        report(context, call, "noExpect");
      }
    };

    return { CallExpression: enter, "CallExpression:exit": exit };
  },
  meta: {
    messages: {
      noExpect:
        "This Effect test has no expect, so it passes whatever the code does. Assert what it should prove.",
    },
    type: "problem",
  },
});

export const effectTestRules = {
  "expect-in-effect-tests": expectInFactoryTests,
  "no-conditional-effect-expect": noConditionalExpect,
  "no-disabled-effect-tests": noDisabled,
  "no-focused-effect-tests": noFocused,
  "no-identical-effect-title": noIdenticalTitle,
  "require-describe-for-effect-tests": requireDescribe,
};
