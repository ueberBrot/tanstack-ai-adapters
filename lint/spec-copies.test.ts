import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as NodePath from "@effect/platform-node-shared/NodePath";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Stream from "effect/Stream";
import { findSpockBinary } from "vitest-spock/node";

const repository = Path.Path.pipe(
  Effect.flatMap((path) => path.fromFileUrl(new URL("..", import.meta.url))),
  Effect.provide(NodePath.layer)
);

const host = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer))
);

interface Node {
  readonly text: string;
  readonly fields: ReadonlyMap<string, Node>;
  readonly items: readonly Node[];
}

const node = (
  text: string,
  fields: ReadonlyMap<string, Node> = new Map(),
  items: readonly Node[] = []
) => ({ fields, items, text }) satisfies Node;

const nothing = node("");

const lexeme = /(?<lexeme>"(?:[^"\\]|\\.)*"|[{}()[\],:])/u;

const readProgram = (text: string) => {
  const tokens = text
    .split(lexeme)
    .map((token) => token.trim())
    .filter((token) => token !== "");

  let at = 0;

  const isNext = (mark: string) => tokens[at] === mark;

  const take = () => {
    at += 1;

    return tokens[at - 1] ?? "";
  };

  const skip = (mark: string) => {
    if (isNext(mark)) {
      at += 1;
    }
  };

  const until = <A>(close: string, entry: () => A) => {
    const entries: A[] = [];

    while (at < tokens.length && !isNext(close)) {
      entries.push(entry());

      skip(",");
    }

    skip(close);

    return entries;
  };

  const value: () => Node = () => {
    const token = take();

    if (token === "[" || token === "(") {
      return node(token, new Map(), until(token === "[" ? "]" : ")", value));
    }

    if (isNext("{")) {
      skip("{");

      return node(
        token,
        new Map(
          until("}", () => {
            const key = take();

            skip(":");

            return [key, value()] as const;
          })
        )
      );
    }

    if (isNext("(")) {
      skip("(");

      return node(token, new Map(), until(")", value));
    }

    return node(token);
  };

  const program = value();

  return { program, unread: tokens.length - at };
};

const field = (value: Node | undefined, key: string) =>
  value?.fields.get(key) ?? nothing;

const withoutModule = (text: string) =>
  text.replaceAll(/\b[a-z_][\da-z_]*::/gu, "");

const nameOf = (value: Node) =>
  withoutModule(field(value, "name").text).replaceAll('"', "");

const indexOf = (value: Node | undefined) => Number(value?.items[0]?.text);

const settingsOf = (program: Node) => {
  const tys = field(program, "tys").items;

  const ids = new Map([
    ["ActionId", field(program, "actions").items.map(nameOf)],
    ["ConstId", field(program, "consts").items.map(nameOf)],
    ["FnId", field(program, "fns").items.map(nameOf)],
    ["TypeId", field(program, "types").items.map(nameOf)],
  ]);

  const resolve: (value: Node) => Node = (value) => {
    const names = ids.get(value.text);

    if (names !== undefined) {
      return node(value.text, new Map(), [node(names[indexOf(value)] ?? "?")]);
    }

    if (value.text === "Ty") {
      return resolve(tys[indexOf(value)] ?? nothing);
    }

    return node(
      withoutModule(value.text),
      new Map(
        [...value.fields].flatMap(([key, inner]) =>
          key === "span" ? [] : [[key, resolve(inner)] as const]
        )
      ),
      value.items.map(resolve)
    );
  };

  const constants = ids.get("ConstId") ?? [];

  const bindsItsNamesake = (constant: Node) => {
    const bound = field(field(constant, "value").items[0], "kind");

    return (
      bound.text === "Const" &&
      constants[indexOf(bound.items[0])] === nameOf(constant)
    );
  };

  const entries: readonly (readonly [string, Node])[] = [
    ["state", resolve(field(program, "state"))] as const,
    ...field(program, "types").items.map(
      (type) => [`type ${nameOf(type)}`, resolve(type)] as const
    ),
    ...field(program, "consts").items.flatMap((constant) =>
      bindsItsNamesake(constant)
        ? []
        : [
            [
              `const ${nameOf(constant)}`,
              resolve(field(constant, "value")),
            ] as const,
          ]
    ),
    ...[...field(program, "model").fields].flatMap(([key, inner]) =>
      key === "name" || key === "span"
        ? []
        : [[`model ${key}`, resolve(inner)] as const]
    ),
  ];

  return { keys: entries.map(([key]) => key), settings: new Map(entries) };
};

const lowered = (spec: string, model: string) =>
  repository.pipe(
    Effect.flatMap((rootDir) =>
      ChildProcess.make(
        findSpockBinary({ rootDir }) ?? "spock",
        ["x", "ir", spec, "--model", model],
        { cwd: rootDir }
      )
    ),
    Effect.flatMap((handle) =>
      Effect.all(
        {
          code: handle.exitCode,
          errors: Stream.mkString(Stream.decodeText(handle.stderr)),
          output: Stream.mkString(Stream.decodeText(handle.stdout)),
        },
        { concurrency: "unbounded" }
      )
    ),
    Effect.filterOrFail(
      ({ code }) => code === 0,
      ({ code, errors }) =>
        new Error(
          `spock x ir ${spec} --model ${model} exited with ${code}: ${errors}`
        )
    ),
    Effect.map(({ output }) => readProgram(output)),
    Effect.scoped
  );

const modelSettings = [
  "assumptions",
  "constraints",
  "deadlock",
  "fairness",
  "hidden",
  "inductive",
  "init",
  "invariants",
  "next",
  "properties",
  "step_constraints",
  "step_properties",
  "symmetry",
  "terminal",
  "view",
].map((setting) => `model ${setting}`);

describe("a model that copies the base model of another spec file", () => {
  it.live.each([
    {
      consts: ["BUGS"],
      copy: ["spec/sandbox_native/provider_host.spock", "tamper_record"],
      model: ["invariants", "step_properties"],
      source: ["spec/sandbox_native/provider.spock", "provider"],
    },
    {
      consts: ["BUGS"],
      copy: ["spec/sandbox_native/provider_proxy.spock", "shared_allow_list"],
      model: [],
      source: ["spec/sandbox_native/provider.spock", "provider"],
    },
    {
      consts: ["BUGS"],
      copy: [
        "spec/sandbox_native/folders_calls.spock",
        "roll_back_like_destroy",
      ],
      model: [],
      source: ["spec/sandbox_native/folders.spock", "folders"],
    },
    {
      consts: ["BUGS"],
      copy: ["spec/sandbox_native/reports_bugs.spock", "marks_nothing"],
      model: [],
      source: ["spec/sandbox_native/reports.spock", "reports_on_bun"],
    },
    {
      consts: ["REVERTED"],
      copy: ["spec/sandbox_native/watcher_fixes.spock", "follows_links"],
      model: ["invariants", "step_properties"],
      source: ["spec/sandbox_native/watcher.spock", "watcher"],
    },
  ] as const)(
    "$copy.1 in $copy.0 keeps every setting of $source.1 but its own flags",
    Effect.fnUntraced(function* inKeepsEverySetting({
      consts,
      copy,
      model,
      source,
    }) {
      const [copied, original] = yield* Effect.all([
        lowered(copy[0], copy[1]),
        lowered(source[0], source[1]),
      ]).pipe(Effect.provide(host));

      const copiedRead = settingsOf(copied.program);
      const originalRead = settingsOf(original.program);
      const copiedSettings = copiedRead.settings;
      const originalSettings = originalRead.settings;

      expect([copiedRead.keys.length, originalRead.keys.length]).toStrictEqual([
        copiedSettings.size,
        originalSettings.size,
      ]);

      const own = new Set([
        ...consts.map((name) => `const ${name}`),
        ...model.map((name) => `model ${name}`),
      ]);

      const shared = [...originalSettings].filter(
        ([setting]) => !own.has(setting)
      );

      expect([copied.unread, original.unread]).toStrictEqual([0, 0]);

      expect(
        [...originalSettings.keys()]
          .filter((setting) => setting.startsWith("model "))
          .toSorted()
      ).toStrictEqual(modelSettings);

      expect(originalSettings.get("model init")?.items[0]?.text).toMatch(
        /::init$/u
      );

      expect([...copiedSettings.keys()].toSorted()).toStrictEqual(
        [...originalSettings.keys()].toSorted()
      );

      for (const [setting, value] of shared) {
        expect.soft(copiedSettings.get(setting), setting).toStrictEqual(value);
      }

      for (const setting of own) {
        expect
          .soft(copiedSettings.get(setting), setting)
          .not.toStrictEqual(originalSettings.get(setting));
      }
    })
  );
});
