import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Schema from "effect/Schema";

import { recordAttribute } from "../sandbox-folder-name.ts";
import { collectText, exitCodeOf } from "./exit-status.ts";
import type { SandboxAccess } from "./folders.ts";

class RecordNotWritten extends Data.TaggedError("RecordNotWritten")<{
  readonly root: string;
  readonly stderr: string;
}> {
  override get message() {
    return `seatbelt: cannot write the record of ${JSON.stringify(this.root)}: ${this.stderr.trim()}`;
  }
}

const RecordJson = Schema.fromJsonString(
  Schema.Struct({
    network: Schema.Boolean,
    root: Schema.String,
    workspaceRoot: Schema.String,
    writeWorkspace: Schema.Boolean,
  })
);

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

export const writeRecord = (root: string, access: SandboxAccess) =>
  Schema.encodeEffect(RecordJson)({ ...access, root }).pipe(
    Effect.flatMap((record) =>
      xattr(["-w", "-s", recordAttribute, record, root])
    ),
    Effect.flatMap(({ exitCode, stderr }) =>
      exitCode === 0
        ? Effect.void
        : Effect.fail(new RecordNotWritten({ root, stderr }))
    )
  );

export const readRecord = (root: string) =>
  Effect.gen(function* read() {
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

    return record.pipe(
      Option.filter(({ root: recorded }) => recorded === root),
      Option.map(
        ({ network, workspaceRoot, writeWorkspace }) =>
          ({ network, workspaceRoot, writeWorkspace }) satisfies SandboxAccess
      )
    );
  });
