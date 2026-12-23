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

    await sandbox.process.exec(`{ ${calls}; } > answers.txt`);

    return await sandbox.fs.read("answers.txt");
  }
);

await Effect.runPromise(Console.log(output.trim()));
