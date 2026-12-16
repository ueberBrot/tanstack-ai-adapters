import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Schema from "effect/Schema";

import { collectText, exitCodeOf } from "../platform/exitStatus.ts";
import { RecordJson, RecordNotWritten } from "../platform/record.ts";
import type { SandboxRecord } from "../platform/record.ts";

export const recordAttribute = "tanstack-seatbelt.record";

const xattr = (args: readonly string[]) =>
  Effect.scoped(
    Effect.gen(function* runXattr() {
      const handle = yield* ChildProcess.make("/usr/bin/xattr", args, {
        env: {},
        extendEnv: false,
        stdin: "ignore",
      });

      return yield* Effect.all(
        {
          exitCode: handle.exitStatus.pipe(Effect.map(exitCodeOf)),
          stderr: collectText(handle.stderr),
          stdout: collectText(handle.stdout),
        },
        { concurrency: "unbounded" }
      );
    })
  );

export const writeRecord = (record: SandboxRecord) =>
  Schema.encodeEffect(RecordJson)(record).pipe(
    Effect.flatMap((encoded) =>
      xattr(["-w", "-s", recordAttribute, encoded, record.root])
    ),
    Effect.flatMap(({ exitCode, stderr }) =>
      exitCode === 0
        ? Effect.void
        : Effect.fail(
            new RecordNotWritten({
              provider: "seatbelt",
              root: record.root,
              stderr,
            })
          )
    )
  );

export const readRecord = Effect.fnUntraced(function* read(root: string) {
  const { exitCode, stdout } = yield* xattr([
    "-p",
    "-s",
    recordAttribute,
    root,
  ]);

  const record =
    exitCode === 0
      ? yield* Schema.decodeUnknownEffect(RecordJson)(
          stdout.replace(/\n$/u, ""),
          { onExcessProperty: "error" }
        ).pipe(Effect.option)
      : Option.none();

  return record.pipe(Option.filter(({ root: recorded }) => recorded === root));
});
