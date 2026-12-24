import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";

import { nativeSandbox } from "../platform.test-utils.ts";

const { baseDir, url } = await Effect.runPromise(
  Config.all({
    baseDir: Config.String("HOST_BASE_DIR"),
    url: Config.String("HOST_URL"),
  })
);

const sandbox = await nativeSandbox({
  baseDir,
  network: { allow: ["127.0.0.1"] },
  publishPorts: [3000],
}).create({});

await sandbox.ports.connect(3000);

const { stdout } = await sandbox.process.exec(
  `curl -s -p --max-time 1 ${url}hold; curl -s ${url}`
);

await Effect.runPromise(Console.log(stdout));
