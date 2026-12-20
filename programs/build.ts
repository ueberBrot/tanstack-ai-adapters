import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as NodePath from "@effect/platform-node-shared/NodePath";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { Rolldown } from "vite-plus/pack";

const compile = Effect.fnUntraced(function* compileProgram(
  name: "relay" | "watcher"
) {
  const path = yield* Path.Path;

  const input = yield* path.fromFileUrl(
    new URL(`bubblewrap/${name}.ts`, import.meta.url)
  );

  const { output } = yield* Effect.tryPromise(
    async () =>
      await Rolldown.build({
        input,
        output: { format: "cjs", minify: true },
        platform: "node",
        write: false,
      })
  );

  const [program] = output;

  if (
    output.length !== 1 ||
    program.dynamicImports.length > 0 ||
    program.imports.some((id) => !id.startsWith("node:"))
  ) {
    return yield* Effect.fail(
      new Error(`${name} must run with only Node built-ins`)
    );
  }

  return program.code;
});

const build = Effect.gen(function* buildHelpers() {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;

  const destination = yield* path.fromFileUrl(
    new URL("../packages/sandbox-native/programs.json", import.meta.url)
  );

  const programs = yield* Effect.all(
    { relay: compile("relay"), watcher: compile("watcher") },
    { concurrency: "unbounded" }
  );

  yield* fs.writeFileString(destination, JSON.stringify(programs));
});

export default async function buildPrograms() {
  await Effect.runPromise(
    Effect.provide(build, Layer.merge(NodeFileSystem.layer, NodePath.layer))
  );
}

if (import.meta.main) {
  await buildPrograms();
}
