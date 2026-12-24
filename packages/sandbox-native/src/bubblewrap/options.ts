import * as Schema from "effect/Schema";

import { relayPort } from "../net/reservedPorts.ts";
import {
  decodeWith,
  DenyWriteEntry,
  isRelativePattern,
  optionFields,
} from "../platform/options.ts";
import { Port } from "../platform/port.ts";
import type { BubblewrapSandboxOptions } from "./BubblewrapOptions.ts";

const Options = Schema.Struct(
  optionFields(
    DenyWriteEntry.check(
      Schema.makeFilter(
        (entry) =>
          !isRelativePattern(entry) ||
          entry.includes("/") ||
          !entry.includes("*") ||
          `${JSON.stringify(entry)} has a * directly in dir, which would stop every new file there: name the files, as in ".env" and ".env.local"`
      )
    ),
    Port.check(
      Schema.makeFilter(
        (port) =>
          port !== relayPort ||
          `the relay to the proxy listens on port ${relayPort} next to every command`
      )
    )
  )
);

export const decodeOptions = (input: BubblewrapSandboxOptions) =>
  decodeWith(Options, "bubblewrapSandbox()", input);
