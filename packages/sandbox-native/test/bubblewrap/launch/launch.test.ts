import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { launch } from "../../../src/bubblewrap/launch.ts";
import { state } from "../../native.test-utils.ts";
import { onHost } from "../../sandbox.test-utils.ts";
import { withEmptyTables } from "./sockets.test-utils.ts";

const launchWith = (env: Readonly<Record<string, string>>) =>
  launch({
    plan: {
      allowWrite: [],
      everything: true,
      hostPath: "/usr/bin",
      waypoints: [],
      otherSandboxes: [],
      readable: [],
      sockets: [],
      unreadable: ["/etc/hosts", state],
      writable: [],
      writeDenied: { except: [], paths: [], patterns: [], roots: [] },
    },
    script: (guard) => [guard, "sh"],
    surroundings: { cwd: "/usr", env },
  }).pipe(withEmptyTables, Effect.scoped);

const secretEnv = { LD_PRELOAD: "/workspace/evil.so", TOKEN: "a-secret" };

describe("the start of bwrap", () => {
  it.live(
    "gives bwrap no variable of the command, and keeps their values out of its arguments, which every user can read",
    Effect.fnUntraced(function* givesBwrapNoVariable() {
      const { argv, options } = yield* onHost(launchWith(secretEnv));

      const given = yield* Stream.mkString(
        Stream.decodeText(options.additionalFds.fd4.stream)
      );

      expect(options.env).toStrictEqual({});
      expect(options.cwd).toBe("/");
      expect(argv.join(" ")).not.toContain("a-secret");
      expect(given).toContain("--setenv\0TOKEN\0a-secret\0");
      expect(given).toContain("--chdir\0/usr\0");
    })
  );

  it.live(
    "refuses a variable whose NUL character would start another option of bwrap",
    Effect.fnUntraced(function* refusesAVariableWhose() {
      const refused = yield* onHost(
        Effect.flip(launchWith({ X: "1\0--bind\0/\0/" }))
      );

      expect(refused.message).toContain("NUL");
    })
  );
});
