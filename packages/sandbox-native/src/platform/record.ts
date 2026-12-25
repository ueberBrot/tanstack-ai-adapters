import * as Arr from "effect/Array";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Host from "effect/net/Host";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";

import { Adapter } from "../net/policy/modelHosts.ts";
import type { HostPattern } from "../net/policy/policy.ts";
import type { SandboxConfig } from "./options.ts";

export const recordsFolderName = "tanstack-ai-sandbox-native";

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

const NetworkGrant = Schema.Struct({
  allow: Schema.Union([Schema.Literal("all"), Schema.Array(Schema.String)]),
  localBinding: Schema.Boolean,
  publishPorts: Schema.Array(Schema.Number).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([]))
  ),
  trustd: Schema.Boolean,
});

const patternName = Match.type<HostPattern>().pipe(
  Match.tag("Exact", ({ host }) => Host.formatHost(host)),
  Match.tag("Subdomains", ({ parent }) => `*.${parent}`),
  Match.exhaustive
);

export const networkGrantOf = ({
  policy: { allow },
  localBinding,
  publishPorts,
  trustd,
}: SandboxConfig) =>
  ({
    allow:
      allow === "all" ? allow : [...new Set(allow.map(patternName))].toSorted(),
    publishPorts: Arr.sort(new Set(publishPorts), Order.Number),
    localBinding,
    trustd,
  }) satisfies typeof NetworkGrant.Type;

const RecordFields = Schema.Struct({
  adapter: Schema.OptionFromOptionalKey(Adapter),
  dir: Schema.OptionFromOptionalKey(Schema.String),
  mount: Schema.Literals(["Clone", "Direct", "Fork", "Snapshot"]),
  network: Schema.Boolean,
  networkGrant: Schema.optional(NetworkGrant),
  removeOnDestroy: Schema.Boolean,
  root: Schema.String,
  rootFolder: FolderIdentity,
  sourceDir: Schema.OptionFromOptionalKey(Schema.String),
  workspace: Schema.String,
  workspaceFolder: FolderIdentity,
  workspaceRoot: Schema.String,
  writeWorkspace: Schema.Boolean,
});

export type SandboxRecord = typeof RecordFields.Type;

export const RecordJson = Schema.fromJsonString(RecordFields);
