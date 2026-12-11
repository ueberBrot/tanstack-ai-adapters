import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

import { beforeAll, describe, expect, it } from "vite-plus/test";

const driverUrl = new URL("../../src/index.ts", import.meta.url).href;

const script = `
  import { createAgentOsIsolateDriver } from "${driverUrl}";

  const echo = { execute: async (args) => args };
  const context = await createAgentOsIsolateDriver().createContext({
    bindings: { echo },
  });
  const { value } = await context.execute("return await echo('done')");

  await context.dispose();
  console.log(value);
`;

const bun = (process.env["PATH"] ?? "")
  .split(path.delimiter)
  .map((directory) => path.join(directory, "bun"))
  .find((file) => existsSync(file));

describe.each([
  {
    args: ["--input-type=module", "--eval", script],
    command: process.execPath,
    name: "Node.js, which exits on its own",
  },
  ...(bun === undefined
    ? []
    : [
        {
          args: ["--eval", `${script} process.exit();`],
          command: bun,
          name: "Bun",
        },
      ]),
])("host process in $name", ({ args, command }) => {
  let output = "";

  beforeAll(() => {
    output = execFileSync(command, args, { encoding: "utf-8", timeout: 9000 });
  });

  it("gets the result of a tool call", () => {
    expect(output).toBe("done\n");
  });
});
