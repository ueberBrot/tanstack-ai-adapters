import * as Console from "effect/Console";
import * as Effect from "effect/Effect";

import { inRun, toolCall } from "../bridge.test-utils.ts";
import { nativeSandbox } from "../platform.test-utils.ts";

const [output = ""] = await inRun(
  nativeSandbox({ network: { allowLocalBinding: true } }),
  async ({ bridge, sandbox }) => {
    const { stdout } = await sandbox.process.exec(
      [
        toolCall(bridge, "--noproxy ''"),
        toolCall(bridge, "--noproxy '*'"),
      ].join("; ")
    );

    return stdout;
  }
);

await Effect.runPromise(Console.log(output.trim()));
