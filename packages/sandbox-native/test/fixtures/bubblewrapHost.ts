import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  bubblewrapSandbox,
  NativeSandboxUnavailableError,
} from "../../src/Bubblewrap.ts";

const Options = Schema.fromJsonString(
  Schema.Struct({
    baseDir: Schema.optionalKey(Schema.String),
    dir: Schema.optionalKey(Schema.String),
    filesystem: Schema.optionalKey(
      Schema.Struct({ denyWrite: Schema.Array(Schema.String) })
    ),
    network: Schema.optionalKey(
      Schema.Struct({
        allow: Schema.Union([
          Schema.Literal("all"),
          Schema.Array(Schema.String),
        ]),
      })
    ),
    publishPorts: Schema.optionalKey(Schema.Array(Schema.Int)),
    secrets: Schema.optionalKey(
      Schema.Struct({
        deny: Schema.Struct({ files: Schema.Array(Schema.String) }),
      })
    ),
  })
);

const report = async (
  found: Readonly<Record<string, number | string | undefined>>
) => {
  await Effect.runPromise(Console.log(JSON.stringify(found)));
};

const { command, options } = await Effect.runPromise(
  Config.all({
    command: Config.String("HOST_COMMAND").pipe(Config.withDefault("true")),
    options: Config.String("HOST_OPTIONS").pipe(Config.withDefault("{}")),
  })
);

try {
  const box = await bubblewrapSandbox(
    Schema.decodeSync(Options)(options)
  ).create({});

  const watching = await box.fs.watch?.("/workspace", () => {
    process.exitCode = 0;
  });

  const { exitCode, stderr, stdout } = await box.process.exec(command);

  await watching?.stop();

  await box.destroy();

  await report({ exitCode, stderr, stdout });
} catch (error) {
  if (!(error instanceof NativeSandboxUnavailableError)) {
    throw error;
  }

  const { fixCommand, message, reason } = error;

  await report({ fixCommand, message, reason });
}
