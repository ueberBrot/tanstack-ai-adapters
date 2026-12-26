import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as NodePath from "@effect/platform-node-shared/NodePath";
import { beforeAll, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";

const src = "packages/sandbox-native/src";
const tests = "packages/sandbox-native/test";
const connection = `${src}/net/connection.ts`;

const inSrc = {
  "connect-chokepoint": [
    'import * as NodeSocket from "@effect/platform-node-shared/NodeSocket";\nexport const go = () => NodeSocket.makeNet({ host: "1.1.1.1", port: 80 });',
    'export const go = () => fetch("https://x.test");',
    'import * as Socket from "effect/socket/Socket";\nexport const go = () => Socket.makeWebSocket("wss://x.test");',
  ],
  "environment-through-config": [
    'import * as Config from "effect/Config";\nexport const token = Config.String("TOKEN");',
  ],
  "host-file-changes": [
    'import * as Effect from "effect/Effect";\nimport * as FileSystem from "effect/FileSystem";\nexport const wipe = Effect.gen(function* w() {\n  const fs = yield* FileSystem.FileSystem;\n  yield* fs.remove("/x");\n});',
    'import * as Effect from "effect/Effect";\nimport * as FileSystem from "effect/FileSystem";\nexport const wipe = Effect.flatMap(FileSystem.FileSystem, (it) => it["remove"]("/x"));',
  ],
  "interrupt-is-not-every-failure": [
    'import * as Effect from "effect/Effect";\nexport const go = (stop: Effect.Effect<void>) => Effect.never.pipe(Effect.onInterrupt(() => stop));',
    'import * as Effect from "effect/Effect";\nimport * as Exit from "effect/Exit";\nexport const go = (stop: Effect.Effect<void>) => Effect.addFinalizer((exit) => (Exit.hasInterrupts(exit) ? stop : Effect.void));',
    'import * as Effect from "effect/Effect";\nimport * as Fiber from "effect/Fiber";\nexport const go = (stop: Effect.Effect<void>, fiber: Fiber.Fiber<void>) => Effect.never.pipe(Effect.onInterrupt(() => Effect.andThen(stop, Fiber.interrupt(fiber))));',
    'import * as Effect from "effect/Effect";\nimport * as Exit from "effect/Exit";\nimport * as Scope from "effect/Scope";\nexport const go = (stop: Effect.Effect<void>, scope: Scope.Scope) => Scope.addFinalizerExit(scope, (exit) => (Exit.hasInterrupts(exit) ? stop : Effect.void));',
    'import * as Effect from "effect/Effect";\nimport * as Exit from "effect/Exit";\nexport const go = (stop: Effect.Effect<void>) => Effect.never.pipe(Effect.onExit((exit) => (Exit.hasInterrupts(exit) ? stop : Effect.void)));',
    'import * as Effect from "effect/Effect";\nimport * as Exit from "effect/Exit";\nexport const go = (stop: Effect.Effect<void>) => Effect.never.pipe(Effect.onExit((exit) => Effect.suspend(() => (Exit.hasInterrupts(exit) ? stop : Effect.void))));',
    'import * as Effect from "effect/Effect";\nimport * as Exit from "effect/Exit";\nexport const go = (stop: Effect.Effect<void>) => Effect.never.pipe(Effect.onExitIf(Exit.hasInterrupts, () => stop));',
    'import * as Effect from "effect/Effect";\nimport * as Exit from "effect/Exit";\nexport const go = (stop: Effect.Effect<void>) => Effect.acquireRelease(Effect.void, (_, exit) => (Exit.hasInterrupts(exit) ? stop : Effect.void));',
  ],
  "invalidate-in-one-place": [
    'import * as RcMap from "effect/RcMap";\nexport const drop = (map: RcMap.RcMap<string, string>) => RcMap.invalidate(map, "a");',
  ],
  "limit-collected-output": [
    'import * as Stream from "effect/Stream";\nexport const go = (output: Stream.Stream<Uint8Array>) => Stream.mkUint8Array(output);',
    'import * as Stream from "effect/Stream";\nexport const go = (output: Stream.Stream<string>) => output.pipe(Stream.mkString);',
    'import { collectText } from "../platform/exitStatus.ts";\nexport const go = collectText;',
    'import * as Stream from "effect/Stream";\nexport const go = (output: Stream.Stream<string>) => Stream.runFold(output, () => "", (all, part) => all + part);',
    'import * as Sink from "effect/Sink";\nimport * as Stream from "effect/Stream";\nexport const go = (output: Stream.Stream<string>) => Stream.run(output, Sink.collect());',
    'import * as Sink from "effect/Sink";\nimport * as Stream from "effect/Stream";\nexport const go = (output: Stream.Stream<string>) => output.pipe(Stream.run(Sink.collect()));',
  ],
  "listen-chokepoint": [
    'import * as NodeSocketServer from "@effect/platform-node-shared/NodeSocketServer";\nexport const go = NodeSocketServer.make({ port: 0 });',
    'import { make } from "@effect/platform-node-shared/NodeSocketServer";\nexport const go = make({ port: 0 });',
  ],
  "missing-permission-is-an-answer": [
    'import * as Effect from "effect/Effect";\nexport const seen = Effect.catchReason("PlatformError", "PermissionDenied", () => Effect.succeedNone);',
    'import * as Effect from "effect/Effect";\nexport const seen = Effect.catchReason("PlatformError", `PermissionDenied`, () => Effect.succeedNone);',
    'import * as Effect from "effect/Effect";\nexport const seen = Effect.catchReasons("PlatformError", { PermissionDenied: () => Effect.succeedNone });',
  ],
  "no-effect-run": [
    'import * as Effect from "effect/Effect";\nexport const go = () => Effect.runPromise(Effect.void);',
  ],
  "no-host-environment": [
    'import * as ChildProcess from "effect/process/ChildProcess";\nexport const go = () => ChildProcess.make("ls", [], {});',
    'import * as ChildProcess from "effect/process/ChildProcess";\nexport const go = () => ChildProcess.make("ls", [], { env: {}, extendEnv: true });',
  ],
  "no-host-timers": [
    "export const go = () => setTimeout(() => 1, 5);",
    "export const go = () => globalThis.setInterval(() => 1, 5);",
  ],
  "no-json-parse": ["export const go = (s: string): unknown => JSON.parse(s);"],
  "no-kernel-link-chains": [
    'import * as Effect from "effect/Effect";\nimport * as FileSystem from "effect/FileSystem";\nexport const go = Effect.flatMap(FileSystem.FileSystem, (fs) => fs.realPath("/x"));',
    'import * as Effect from "effect/Effect";\nimport * as FileSystem from "effect/FileSystem";\nexport const go = Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readLink("/x"));',
  ],
  "no-module-loading": [
    'export const go = async () => await import("node:net");',
    'export const go = () => process.getBuiltinModule("node:net");',
  ],
  "no-namespace-aliases": [
    'import * as Effect from "effect/Effect";\nconst E = Effect;\nexport const go = E.void;',
    "const { parse } = JSON;\nexport const go = parse;",
  ],
  "no-path-in-a-written-command": [
    `export const advice = (folder: string) => \`Run chmod u+rwx \${JSON.stringify(folder)}\`;`,
  ],
  "no-try-in-effect-generator": [
    'import * as Effect from "effect/Effect";\nexport const go = Effect.gen(function* g() {\n  try {\n    yield* Effect.void;\n  } finally {\n    yield* Effect.void;\n  }\n});',
  ],
  "perl-with-syscall": ["export const s = `perl -e 'syscall(1)'`;"],
  "process-start-chokepoint": [
    'import * as ChildProcess from "effect/process/ChildProcess";\nexport const go = () => ChildProcess.make("ls", [], { env: {}, extendEnv: false });',
    'export const go = (s: { spawn: (x: string) => string }) => s.spawn("ls");',
  ],
  "profile-in-one-place": [
    'export const p = "(allow file-write*)";',
    'export const p = ["--bind", "/", "/"];',
  ],
  "secure-randomness": ["export const id = () => Math.random();"],
  "signals-in-one-place": [
    'export const go = () => process.kill(1, "SIGKILL");',
    'export const isKill = (s: string) => s === "SIGKILL";',
  ],
  "subpath-imports": [
    'import { Effect } from "effect";\nexport const go = Effect.void;',
  ],
};

const inTests = {
  "go-file-is-a-signal": [
    'export const s = "while [ ! -e go ]; do sleep 1; done; cat go";',
  ],
  "no-effect-run": [
    'import * as Effect from "effect/Effect";\nexport const go = Effect.runSync(Effect.void);',
  ],
  "no-hidden-stderr": [
    'export const s = "rm x 2>/dev/null; echo ok";',
    'export const s = "rm x 2>&-; echo ok";',
  ],
  "perl-with-syscall": ["export const s = `perl -e 'syscall(1)'`;"],
  "test-folders-go-away": [
    'import * as Effect from "effect/Effect";\nimport * as FileSystem from "effect/FileSystem";\nexport const made = Effect.flatMap(FileSystem.FileSystem, (fs) => fs.makeTempDirectory());',
    'import * as Effect from "effect/Effect";\nimport * as FileSystem from "effect/FileSystem";\nexport const made = Effect.flatMap(FileSystem.FileSystem, (fs) => fs["makeTempDirectory"]());',
    'import * as Effect from "effect/Effect";\nimport * as FileSystem from "effect/FileSystem";\nexport const made = Effect.flatMap(FileSystem.FileSystem, (fs) => fs.makeTempFile());',
    'import * as Effect from "effect/Effect";\nimport * as FileSystem from "effect/FileSystem";\nexport const made = Effect.flatMap(FileSystem.FileSystem, ({ makeTempDirectory }) => makeTempDirectory());',
    'import * as Effect from "effect/Effect";\nimport * as FileSystem from "effect/FileSystem";\nexport const made = Effect.flatMap(FileSystem.FileSystem, (fs) => {\n  const { makeTempFile: make } = fs;\n  return make();\n});',
  ],
};

const inPrograms = {
  "program-powers": [
    'import { connect } from "node:net";\nexport const go = () => connect(80, "1.1.1.1");',
    "export const id = () => Math.random();",
    'import { spawn } from "node:child_process";\nexport const go = () => spawn("sh");',
    "export const go = (s: string): unknown => JSON.parse(s);",
    'import * as fs from "node:fs";\nexport const go = (p: string) => fs.rmSync(p, { recursive: true });',
    'import * as fs from "node:fs";\nexport const go = (p: string) => fs["realpathSync"](p);',
    'import * as fs from "node:fs";\nconst other = fs;\nexport const go = other;',
    'export const go = async () => await import("node:net");',
    'import { createHandle } from "../../packages/sandbox-native/src/sandbox/handle.ts";\nexport const go = createHandle;',
    'export { rmSync } from "node:fs";',
    'export * from "node:child_process";',
    'import "node:child_process";',
    "export const go = (() => 1).constructor;",
    'export const go = (() => 1)["constructor"];',
    "const { constructor } = () => 1;\nexport const go = constructor;",
    "export const go = ({ constructor: make }: object) => make;",
    'export const go = ({ ["constructor"]: make }: object) => make;',
    "declare const Bun: { file: (path: string) => string };\nexport const go = Bun;",
    "declare let Bun: { file: (path: string) => string };\nexport const go = () => Bun;",
    "declare function require(name: string): string;\nexport const go = () => require;",
    "declare class Worker {}\nexport const go = () => new Worker();",
    "declare enum Place {\n  Here,\n}\nexport const go = Place.Here;",
    "declare global {\n  var Bun: string;\n}\nexport const go = 1;",
    'import other = require("node:fs");\nexport const go = other;',
    'import { compile } from "../build.ts";\nexport const go = compile;',
  ],
};

const elsewhere = [
  {
    code: 'export { createHandle } from "../sandbox/handle.ts";',
    file: `${src}/net/planted.ts`,
    rule: "layers",
  },
  {
    code: 'import { watcher } from "../bubblewrap/watcher.ts";\nexport const x = watcher;',
    file: `${src}/seatbelt/planted.ts`,
    rule: "layers",
  },
  {
    code: "export const x = 1;",
    file: `${src}/other/planted.ts`,
    rule: "layers",
  },
  {
    code: "export const clean = (value: string) => value.trim();",
    file: `${src}/net/http/planted.ts`,
    rule: "no-unicode-trim",
  },
  {
    code: 'import * as Str from "effect/String";\nexport const clean = Str.trimEnd;',
    file: `${src}/net/http/plantedToo.ts`,
    rule: "no-unicode-trim",
  },
  {
    code: 'import { trim as clean } from "effect/String";\nexport const go = clean;',
    file: `${src}/net/http/plantedImport.ts`,
    rule: "no-unicode-trim",
  },
  {
    code: "const { trimEnd: clean } = String.prototype;\nexport const go = clean;",
    file: `${src}/net/http/plantedMember.ts`,
    rule: "no-unicode-trim",
  },
  {
    code: 'export { createHandle } from "../../sandbox-native/src/sandbox/handle.ts";',
    file: "packages/isolate-agentos/src/planted.ts",
    rule: "public-api",
  },
];

const filesOf = (
  folder: string,
  ending: string,
  planted: Readonly<Record<string, readonly string[]>>
) =>
  Object.entries(planted).flatMap(([rule, codes]) =>
    codes.map((code, at) => ({
      code,
      rule,
      file: `${folder}/planted-${rule}-${at}${ending}`,
    }))
  );

const files = [
  ...filesOf(`${src}/workspace`, ".ts", inSrc),
  ...filesOf(tests, ".test.ts", inTests),
  ...filesOf("programs/bubblewrap", ".ts", inPrograms),
  ...elsewhere,
];

const removedChecks = [
  {
    find: "if (!allowsHost(context.policy, host)) {",
    missing: `${src}/net/policy/policy.ts#allowsHost`,
    replacement: "if (host === undefined) {",
  },
  {
    find: "!allowsAddress(policy, address)",
    missing: `${src}/net/policy/policy.ts#allowsAddress`,
    replacement: "address === undefined",
  },
  {
    find: "return yield* withoutOwnAddresses(context.policy, destination, addresses);",
    missing: `${src}/net/ownAddress.ts#withoutOwnAddresses`,
    replacement: "return addresses;",
  },
  {
    find: "reservedPorts.has(port) ||",
    missing: `${src}/net/reservedPorts.ts#reservedPorts`,
    replacement: "port === 0 ||",
  },
  {
    find: "|| publishedPorts.has(port)",
    missing: `${src}/net/reservedPorts.ts#publishedPorts`,
    replacement: "|| port === 0",
  },
];

const bypass = "export const bypass = connectTo;";

const powered = "programs/bubblewrap/reports.ts";

const inPowered = [
  "export const other = fs;",
  'export const computed = fs["writeSync"];',
  "export const remove = fs.rmSync;",
];

const unusedPower = `power("${powered}", "node:fs", "unlinkSync").`;

const renamed = {
  file: `${src}/workspace/linkStep.ts`,
  find: "export const stepFrom",
  replacement: "export const stepOn",
  symbol: `${src}/workspace/linkStep.ts#stepFrom`,
};

const copied = [
  ".semguard",
  "programs",
  "semguard.toml",
  "packages/isolate-agentos/src",
  "packages/isolate-agentos/test",
  "packages/sandbox-native/package.json",
  src,
  tests,
];

const Report = Schema.fromJsonString(
  Schema.Struct({
    rules: Schema.Array(Schema.Struct({ name: Schema.String })),
    violations: Schema.Array(
      Schema.Struct({
        bindings: Schema.Record(
          Schema.String,
          Schema.Union([Schema.String, Schema.Number])
        ),
        file: Schema.NullOr(Schema.String),
        line: Schema.NullOr(Schema.Number),
        rule: Schema.String,
      })
    ),
  })
);

const host = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer))
);

const replaceIn = Effect.fnUntraced(function* replaceOnce(
  file: string,
  find: string,
  replacement: string
) {
  const fs = yield* FileSystem.FileSystem;

  const text = yield* fs.readFileString(file).pipe(
    Effect.filterOrFail(
      (whole) => whole.split(find).length === 2,
      () => new Error(`${file} does not hold once: ${find}`)
    )
  );

  yield* fs.writeFileString(file, text.replace(find, replacement));
});

const plant = Effect.fnUntraced(function* plantViolations(folder: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  for (const { code, file } of files) {
    const at = path.join(folder, file);

    yield* fs.makeDirectory(path.dirname(at), { recursive: true });

    yield* fs.writeFileString(at, `${code}\n`);
  }

  for (const { find, replacement } of removedChecks) {
    yield* replaceIn(path.join(folder, connection), find, replacement);
  }

  yield* replaceIn(
    path.join(folder, renamed.file),
    renamed.find,
    renamed.replacement
  );

  for (const [file, added] of [
    [connection, bypass],
    [powered, inPowered.join("\n")],
    [".semguard/lib/allowlists.dl", unusedPower],
  ] as const) {
    yield* fs.writeFileString(path.join(folder, file), `${added}\n`, {
      flag: "a",
    });
  }
});

const checkPlanted = Effect.gen(function* checkACopy() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const root = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const folder = yield* fs.makeTempDirectoryScoped();

  for (const each of copied) {
    const to = path.join(folder, each);

    yield* fs.makeDirectory(path.dirname(to), { recursive: true });

    yield* fs.copy(path.join(root, each), to);
  }

  yield* plant(folder);

  const whole = yield* fs.readFileString(path.join(folder, powered));

  const output = yield* spawner.string(
    ChildProcess.make(
      path.join(root, "node_modules/.bin/semguard"),
      ["check", "--format", "json", "--no-server", "--root", folder],
      { cwd: folder }
    )
  );

  return {
    ...(yield* Schema.decodeEffect(Report)(output)),
    inPoweredFile: whole.split("\n"),
  };
}).pipe(Effect.scoped, Effect.provide(host));

describe("the project's semguard rules", () => {
  let checked: Effect.Success<typeof checkPlanted>;

  beforeAll(
    Effect.fnUntraced(function* checkOnce() {
      checked = yield* checkPlanted;
    }),
    60_000
  );

  it("each report every violation planted for them", () => {
    const { inPoweredFile, rules, violations } = checked;

    const own = violations.filter(({ rule }) => !rule.includes("/"));

    const unreported = files.filter(
      (planted) =>
        !own.some(
          ({ file, rule }) => file === planted.file && rule === planted.rule
        )
    );

    expect.soft(unreported).toStrictEqual([]);

    expect
      .soft(
        own
          .filter(({ rule }) => rule === "policy-before-connect")
          .map(({ bindings }) => String(bindings["Check"] ?? bindings["From"]))
          .toSorted()
      )
      .toStrictEqual(
        [
          `${connection}#bypass`,
          ...removedChecks.map(({ missing }) => missing),
        ].toSorted()
      );

    expect
      .soft(
        own
          .filter(
            ({ file, rule }) => file === powered && rule === "program-powers"
          )
          .map(({ line }) => inPoweredFile[(line ?? 0) - 1])
      )
      .toStrictEqual([inPoweredFile[0], ...inPowered]);

    expect
      .soft(
        own
          .filter(({ rule }) => rule === "allowlist-entries-exist")
          .map(({ bindings }) => bindings["Symbol"])
      )
      .toStrictEqual([renamed.symbol]);

    const planted = new Set([
      "allowlist-entries-exist",
      "policy-before-connect",
      ...files.map(({ rule }) => rule),
    ]);

    expect(
      rules
        .map(({ name }) => name)
        .filter((name) => !name.includes("/") && !planted.has(name))
    ).toStrictEqual([]);
  });
});
