import * as Console from "effect/Console";
import * as Effect from "effect/Effect";

import { nativeSandbox } from "../platform.test-utils.ts";

const sandbox = await nativeSandbox().create({});

const { stdout } = await sandbox.process.exec(
  "echo $((40 + 2)) > answer.txt; cat answer.txt"
);

const fromHost = await sandbox.fs.read("answer.txt");

await sandbox.destroy();

await Effect.runPromise(Console.log(`${stdout.trim()} ${fromHost.trim()}`));
