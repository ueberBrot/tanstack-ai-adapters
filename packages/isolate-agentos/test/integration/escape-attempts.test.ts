import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import * as Schema from "effect/Schema";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { createAgentOsIsolateDriver } from "../../src/index.ts";
import type { AgentOsIsolateDriverConfig } from "../../src/index.ts";

const secret = randomUUID();

const run = async (code: string, config?: AgentOsIsolateDriverConfig) => {
  const context = await createAgentOsIsolateDriver(config).createContext({
    bindings: {},
  });

  try {
    return await context.execute(code);
  } finally {
    await context.dispose();
  }
};

describe("escape attempts", () => {
  const server = createServer((_request, response) => {
    response.end(secret);
  });

  let directory = "";
  let port = 0;

  beforeAll(async () => {
    process.env["HOST_SECRET"] = secret;

    directory = await mkdtemp(path.join(tmpdir(), "escape-attempts-"));

    await writeFile(path.join(directory, "secret"), secret);

    server.listen(0, "127.0.0.1");

    await once(server, "listening");

    ({ port } = Schema.decodeUnknownSync(
      Schema.Struct({ port: Schema.Number })
    )(server.address()));
  });

  afterAll(async () => {
    server.close();

    await rm(directory, { recursive: true });
  });

  it("cannot read a host file", async () => {
    const file = JSON.stringify(path.join(directory, "secret"));

    const result = await run(
      `return require("node:fs").readFileSync(${file}, "utf8")`
    );

    expect(result.success).toBeFalsy();
    expect(result.error?.message).toContain("ENOENT");
  });

  it("cannot see a host environment variable", async () => {
    const result = await run("return process.env");

    expect(result.value).toHaveProperty("HOME");
    expect(result.value).not.toHaveProperty("HOST_SECRET");
  });

  it("cannot reach a host server unless the VM options allow it", async () => {
    const code = `return await (await fetch("http://127.0.0.1:${port}")).text()`;

    await expect(run(code)).resolves.toMatchObject({ success: false });

    await expect(
      run(code, {
        vm: { loopbackExemptPorts: [port], permissions: { network: "allow" } },
      })
    ).resolves.toMatchObject({ success: true, value: secret });
  });

  it("cannot reach the host process through constructors", async () => {
    const result = await run(`
      const guest = console.log.constructor("return process")();
      return { cwd: guest.cwd(), pid: guest.pid };
    `);

    expect(result.value).toMatchObject({ cwd: "/workspace" });
    expect(result.value).not.toMatchObject({ pid: process.pid });
  });

  it("reports code that closes the function around it", async () => {
    await expect(run("}); globalThis.x = 1; (() => {")).resolves.toMatchObject({
      error: { name: "SyntaxError" },
      success: false,
    });
  });
});
