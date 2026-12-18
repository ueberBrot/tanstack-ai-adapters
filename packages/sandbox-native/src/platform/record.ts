import * as Data from "effect/Data";
import * as Schema from "effect/Schema";

import { Adapter } from "../net/policy/modelHosts.ts";

export class RecordNotWritten extends Data.TaggedError("RecordNotWritten")<{
  readonly provider: string;
  readonly root: string;
  readonly stderr: string;
}> {
  override get message() {
    return `${this.provider}: cannot write the record of ${JSON.stringify(this.root)}: ${this.stderr.trim()}`;
  }
}

export const FolderIdentity = Schema.Struct({
  born: Schema.Number,
  device: Schema.BigIntFromString,
  inode: Schema.BigIntFromString,
});

const RecordFields = Schema.Struct({
  adapter: Schema.OptionFromOptionalKey(Adapter),
  dir: Schema.OptionFromOptionalKey(Schema.String),
  mount: Schema.Literals(["Clone", "Direct"]),
  network: Schema.Boolean,
  removeOnDestroy: Schema.Boolean,
  root: Schema.String,
  rootFolder: FolderIdentity,
  workspace: Schema.String,
  workspaceFolder: FolderIdentity,
  workspaceRoot: Schema.String,
  writeWorkspace: Schema.Boolean,
});

export type SandboxRecord = typeof RecordFields.Type;

export const RecordJson = Schema.fromJsonString(RecordFields);
