import * as Data from "effect/Data";
import * as Schema from "effect/Schema";

import { Adapter } from "../net/modelHosts.ts";

export class RecordNotWritten extends Data.TaggedError("RecordNotWritten")<{
  readonly provider: string;
  readonly root: string;
  readonly stderr: string;
}> {
  override get message() {
    return `${this.provider}: cannot write the record of ${JSON.stringify(this.root)}: ${this.stderr.trim()}`;
  }
}

const RecordFields = Schema.Struct({
  adapter: Schema.OptionFromOptionalKey(Adapter),
  dir: Schema.OptionFromOptionalKey(Schema.String),
  mount: Schema.Literals(["Clone", "Direct"]),
  network: Schema.Boolean,
  removeOnDestroy: Schema.Boolean,
  root: Schema.String,
  rootFolder: Schema.String,
  workspace: Schema.String,
  workspaceFolder: Schema.String,
  workspaceRoot: Schema.String,
  writeWorkspace: Schema.Boolean,
});

export type SandboxRecord = typeof RecordFields.Type;

export const RecordJson = Schema.fromJsonString(RecordFields);
