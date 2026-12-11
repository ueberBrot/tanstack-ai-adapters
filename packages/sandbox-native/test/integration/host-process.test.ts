import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, it } from "vite-plus/test";

const fixture = fileURLToPath(
  new URL("host-process.fixture.ts", import.meta.url)
);

const bun = (process.env["PATH"] ?? "")
  .split(path.delimiter)
  .map((directory) => path.join(directory, "bun"))
  .find((file) => existsSync(file));

describe.each([
  { command: process.execPath, name: "Node.js" },
  ...(bun === undefined ? [] : [{ command: bun, name: "Bun" }]),
])("proxy in a $name host process", ({ command }) => {
  let output = "";

  beforeAll(() => {
    output = execFileSync(command, [fixture], {
      encoding: "utf-8",
      timeout: 9000,
    });
  });

  it("tunnels over TCP and a Unix socket and refuses a loopback name", () => {
    expect(output).toBe("tcp ping\nunix ping\nloopback name 403\n");
  });
});
