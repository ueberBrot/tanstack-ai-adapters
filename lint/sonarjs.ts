import sonarjs, { rules } from "eslint-plugin-sonarjs";

const emptyTestFile = rules["no-empty-test-file"];

const exclusiveTests = rules["no-exclusive-tests"];

const effectRunner = /^it\.(?:effect|live)(?:\.|$)/u;

const nameOf = (
  node: Parameters<
    NonNullable<ReturnType<typeof emptyTestFile.create>["CallExpression"]>
  >[0]["callee"]
): string => {
  if (node.type === "Identifier") {
    return node.name;
  }

  if (node.type === "MemberExpression" && node.property.type === "Identifier") {
    return `${nameOf(node.object)}.${node.property.name}`;
  }

  return "";
};

const create = (context: Parameters<typeof emptyTestFile.create>[0]) => {
  let runsEffect = false;

  const listener = emptyTestFile.create(context);

  const call: NonNullable<typeof listener.CallExpression> = (node) => {
    runsEffect ||= effectRunner.test(nameOf(node.callee));

    listener.CallExpression?.(node);
  };

  const end: NonNullable<(typeof listener)["Program:exit"]> = (node) => {
    if (!runsEffect) {
      listener["Program:exit"]?.(node);
    }
  };

  return { ...listener, CallExpression: call, "Program:exit": end };
};

type Call = Parameters<
  NonNullable<ReturnType<typeof exclusiveTests.create>["CallExpression"]>
>[0];

const withoutRunner = (node: Call) => {
  const { callee } = node;

  if (
    callee.type !== "MemberExpression" ||
    callee.object.type !== "MemberExpression" ||
    !effectRunner.test(`${nameOf(callee.object)}.`)
  ) {
    return node;
  }

  return {
    ...node,
    callee: { ...callee, object: callee.object.object },
  } satisfies Call;
};

const createExclusive = (
  context: Parameters<typeof exclusiveTests.create>[0]
) => {
  const listener = exclusiveTests.create(context);

  const call: NonNullable<typeof listener.CallExpression> = (node) => {
    listener.CallExpression?.(withoutRunner(node));
  };

  return { ...listener, CallExpression: call };
};

export default {
  ...sonarjs,
  rules: {
    ...sonarjs.rules,
    "no-empty-test-file": { ...emptyTestFile, create },
    "no-exclusive-tests": { ...exclusiveTests, create: createExclusive },
  },
};
