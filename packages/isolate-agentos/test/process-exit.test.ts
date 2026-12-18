import * as NodeServices from "@effect/platform-node/NodeServices";
import { beforeAll, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";

const driverUrl = new URL("../src/index.ts", import.meta.url).href;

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

const bunInstalled = await Effect.runPromise(
  ChildProcessSpawner.ChildProcessSpawner.pipe(
    Effect.flatMap((spawner) =>
      spawner.exitCode(ChildProcess.make("bun", ["--version"]))
    ),
    Effect.isSuccess,
    Effect.provide(NodeServices.layer)
  )
);

const outputOf = Effect.fnUntraced(function* outputOf(
  command: string,
  args: readonly string[]
) {
  return yield* Effect.gen(function* runHost() {
    const host = yield* ChildProcess.make(command, args, {
      stderr: "inherit",
    });

    const [output, exitCode] = yield* Effect.all(
      [Stream.mkString(Stream.decodeText(host.stdout)), host.exitCode],
      { concurrency: "unbounded" }
    );

    if (exitCode !== 0) {
      return yield* Effect.die(
        new Error(`${command} exited with code ${exitCode}`)
      );
    }

    return output;
  }).pipe(
    Effect.scoped,
    Effect.timeout("9 seconds"),
    Effect.provide(NodeServices.layer)
  );
});

describe.each([
  {
    args: ["--input-type=module", "--eval", script],
    command: process.execPath,
    name: "Node.js, which exits on its own",
  },
  ...(bunInstalled
    ? [
        {
          args: ["--eval", `${script} process.exit();`],
          command: "bun",
          name: "Bun",
        },
      ]
    : []),
])("host process in $name", ({ args, command }) => {
  let output = "";

  beforeAll(
    Effect.fnUntraced(function* setUp() {
      output = yield* outputOf(command, args);
    })
  );

  it("gets the result of a tool call", () => {
    expect(output).toBe("done\n");
  });
});
