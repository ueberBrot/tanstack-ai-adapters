import { execFileSync } from "node:child_process";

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

describe("host process in Node.js, which exits on its own", () => {
  let output = "";

  beforeAll(() => {
    output = execFileSync(
      process.execPath,
      ["--input-type=module", "--eval", script],
      { encoding: "utf-8", timeout: 9000 }
    );
  });

  it("gets the result of a tool call", () => {
    expect(output).toBe("done\n");
  });
});
