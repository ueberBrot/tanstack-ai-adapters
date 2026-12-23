import * as Console from "effect/Console";
import * as Effect from "effect/Effect";

import { inRun, toolCall } from "../bridge.test-utils.ts";
import { nativeSandbox } from "../platform.test-utils.ts";

const [output = ""] = await inRun(
  nativeSandbox({ network: { allowLocalBinding: true } }),
  async ({ bridge, sandbox }) => {
    const calls = [
      toolCall(bridge, "--noproxy ''"),
      toolCall(bridge, "--noproxy '*'"),
    ].join("; ");

    const { stdout } = await sandbox.process.exec(
      `{ ${calls}; } | tee answers.txt`
    );

    return `${stdout}in the file\n${await sandbox.fs.read("answers.txt")}`;
  }
);

await Effect.runPromise(Console.log(output.trim()));
