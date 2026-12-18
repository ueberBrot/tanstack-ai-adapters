import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { hosts } from "./Hosts.ts";
import { parseHostPattern } from "./policy.ts";
import type { Policy } from "./policy.ts";

export const Adapter = Schema.Literals(["claude-code", "codex", "grok-build"]);

const modelHosts = {
  "claude-code": hosts.claudeCode,
  codex: hosts.codex,
  "grok-build": hosts.grokBuild,
} satisfies Record<typeof Adapter.Type, readonly string[]>;

export const withModelHosts = (
  allow: Policy["allow"],
  adapter: Option.Option<typeof Adapter.Type>
) =>
  allow === "all" || Option.isNone(adapter)
    ? allow
    : [
        ...allow,
        ...modelHosts[adapter.value].map((host) =>
          Result.getOrThrow(parseHostPattern(host))
        ),
      ];
