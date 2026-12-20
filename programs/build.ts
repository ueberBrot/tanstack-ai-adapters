import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { Rolldown } from "vite-plus/pack";

const compile = async (name: "relay" | "watcher") => {
  const input = fileURLToPath(
    new URL(`bubblewrap/${name}.ts`, import.meta.url)
  );

  const { output } = await Rolldown.build({
    input,
    output: { format: "cjs", minify: true },
    platform: "node",
    write: false,
  });

  const [program] = output;

  if (
    output.length !== 1 ||
    program.dynamicImports.length > 0 ||
    program.imports.some((id) => !id.startsWith("node:"))
  ) {
    throw new Error(`${name} must run with only Node built-ins`);
  }

  return program.code;
};

export default async function buildPrograms() {
  const [relay, watcher] = await Promise.all([
    compile("relay"),
    compile("watcher"),
  ]);

  await writeFile(
    new URL("../packages/sandbox-native/programs.json", import.meta.url),
    JSON.stringify({ relay, watcher })
  );
}

if (import.meta.main) {
  await buildPrograms();
}
