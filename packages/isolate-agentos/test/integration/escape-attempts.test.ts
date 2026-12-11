import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { createAgentOsIsolateDriver } from "../../src/index.ts";
import type { AgentOsIsolateDriverConfig } from "../../src/index.ts";

const secret = SecureRandom.uuidV4Unsafe();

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
  const host = ManagedRuntime.make(
    HttpServer.serve(Effect.succeed(HttpServerResponse.text(secret))).pipe(
      Layer.provideMerge(NodeHttpServer.layerTest)
    )
  );

  let directory = "";
  let port = 0;
  let secretFile = "";

  beforeAll(async () => {
    process.env["HOST_SECRET"] = secret;

    ({ directory, port, secretFile } = await host.runPromise(
      Effect.gen(function* writeHostSecret() {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const server = yield* HttpServer.HttpServer;

        const made = yield* fs.makeTempDirectory({
          prefix: "escape-attempts-",
        });

        const file = path.join(made, "secret");

        yield* fs.writeFileString(file, secret);

        return {
          directory: made,
          port: Schema.decodeUnknownSync(
            Schema.Struct({ port: Schema.Number })
          )(server.address).port,
          secretFile: file,
        };
      })
    ));
  });

  afterAll(async () => {
    await host.runPromise(
      FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.remove(directory, { recursive: true }))
      )
    );

    await host.dispose();
  });

  it("cannot read a host file", async () => {
    const file = JSON.stringify(secretFile);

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
