import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { recordAttribute } from "../sandbox-folder-name.ts";
import { collectText, exitCodeOf } from "./exit-status.ts";
import type { SandboxAccess } from "./folders.ts";

export interface SandboxRecord extends SandboxAccess {
  readonly removeOnDestroy: boolean;
  readonly workspace: string;
}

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
    removeOnDestroy: Schema.Boolean,
    root: Schema.String,
    workspace: Schema.String,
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

export const writeRecord = (root: string, record: SandboxRecord) =>
  Schema.encodeEffect(RecordJson)({ ...record, root }).pipe(
    Effect.flatMap((encoded) =>
      xattr(["-w", "-s", recordAttribute, encoded, root])
    ),
    Effect.flatMap(({ exitCode, stderr }) =>
      exitCode === 0
        ? Effect.void
        : Effect.fail(new RecordNotWritten({ root, stderr }))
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

  return record.pipe(
    Option.filter(({ root: recorded }) => recorded === root),
    Option.map(Struct.omit(["root"]))
  );
});
