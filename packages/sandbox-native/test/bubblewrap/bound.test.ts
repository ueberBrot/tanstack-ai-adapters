import { afterAll, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";
import { createCoverageTracker, createTrace } from "vitest-spock";
import { runSpockTrace } from "vitest-spock/node";

import { launch } from "../../src/bubblewrap/launch.ts";
import { throughRelay } from "../../src/bubblewrap/relay.ts";
import { isLinux } from "../platform.test-utils.ts";
import { onHost } from "../sandbox.test-utils.ts";
import { sh, visibleFolder } from "./linux.test-utils.ts";

const repository = new URL("../../../..", import.meta.url).pathname;

const coverage = createCoverageTracker();

const slowInit = [
  "--as-pid-1",
  "/bin/sh",
  "-c",
  [
    '"$@" &',
    'n=0; while [ "$n" -lt 200000 ]; do n=$((n + 1)); done; echo bound; wait',
    'n=0; while sleep 0.05; set -- /proc/[0-9]*; [ "$#" -gt 1 ]; do n=$((n + 1)); [ "$n" -lt 20 ] || { echo left; exit; }; done',
  ].join("\n"),
  "sh",
];

const hostThatHears = (then: string) =>
  [
    'mkfifo "$folder/go"',
    `{ until grep -q ok "$out"; do sleep 0.02; done; sleep 0.1; ${then}; } >"$folder/go" 2>/dev/null &`,
    '"$@" 3>/dev/null 4<"$folder/args" 5>>"$out" 6<"$folder/go" >>"$out" 2>&1',
  ].join("\n");

const hosts = {
  closed:
    '{ sleep 0.1; "$@" 3>/dev/null 4<"$folder/args" 5>&1 6</dev/null >>"$out" 2>&1; } | true',
  dying: hostThatHears('echo closed >>"$out"'),
  living: hostThatHears('echo answer >>"$out"; echo go'),
};

type Host = keyof typeof hosts;

const startUnder = async (host: Host) => {
  const { argv, options } = await onHost(
    launch({
      plan: {
        allowWrite: [],
        everything: true,
        hostPath: "/usr/bin",
        linkFree: [],
        otherSandboxes: [],
        readable: [],
        sockets: [],
        unreadable: [],
        writable: [],
        writeDenied: { except: [], paths: [], patterns: [], roots: [] },
      },
      script: (guard, started) => throughRelay(guard, started, "echo ran", []),
      surroundings: { cwd: "/", env: {} },
    }).pipe(Effect.scoped)
  );

  const folder = await visibleFolder();

  await onHost(
    Effect.gen(function* writeArguments() {
      const fs = yield* FileSystem.FileSystem;

      const args = yield* Stream.mkString(
        Stream.decodeText(options.additionalFds.fd4.stream)
      );

      yield* fs.writeFileString(`${folder}/args`, args);
    })
  );

  const command = argv.indexOf("/bin/sh");

  const output = await sh(
    `folder="$1"; out="$1/out"; shift\n${hosts[host]}\ncat "$out"`,
    [folder, ...argv.slice(0, command), ...slowInit, ...argv.slice(command)]
  );

  return output
    .split("\n")
    .filter((line) => /^(?:answer|bound|closed|left|ok|ran)$/u.test(line));
};

const againstSpec = async (host: Host, seen: readonly string[]) => {
  const trace = createTrace({
    host: true,
    init: "Starting",
    let_go: false,
    open: true,
    outer: "Starting",
    relay: false,
    script: "NotYet",
    signalled: false,
  });

  trace.step("bind_outer").step("let_init_go").step("start_script");

  if (host !== "living") {
    trace.step("kill_host", [], { host: false });
  }

  if (host === "closed") {
    trace.step("close_files", [], { open: false });
  }

  for (const line of seen) {
    if (line === "bound") {
      trace.step("bind_init", [], { init: "Bound" });
    } else if (line === "ok") {
      trace.step("say", [], { script: "Asking" });
    } else if (line === "answer") {
      trace.step("answer", [], { script: "Running" });
    } else if (line === "closed") {
      trace.step("close_files", [], { open: false });
    }
  }

  if (host === "closed") {
    trace.step("say", [], { script: "Asking" });
  }

  if (!seen.includes("ran")) {
    trace.step("give_up", [], {
      relay: seen.includes("left"),
      script: "Ended",
    });

    trace.step("end_init", [], { init: "Gone" });
  }

  const report = await runSpockTrace(
    {
      model: "start",
      ndjson: trace.toNdjson(),
      spec: "spec/sandbox-native-start.spock",
    },
    { rootDir: repository }
  );

  coverage.record(report, trace.lines());

  return report.outcome;
};

describe.skipIf(!isLinux)(
  "the start of a command against spec/sandbox-native-start.spock",
  () => {
    afterAll(() => {
      const { leafActions } = coverage.snapshot();

      coverage.assertCoverage({
        requireActions: leafActions.filter(
          (name) => !["Start::fail_outer", "Start::signal"].includes(name)
        ),
      });
    });

    it.each<{
      readonly host: Host;
      readonly name: string;
      readonly seen: readonly string[];
    }>([
      {
        host: "living",
        name: "asks the host only when the init process ends with bwrap, and runs the command after the answer",
        seen: ["bound", "ok", "answer", "ran", "left"],
      },
      {
        host: "dying",
        name: "runs no command and leaves no relay when the files of the host are open a little longer than it lives",
        seen: ["bound", "ok", "closed"],
      },
      {
        host: "closed",
        name: "runs no command and leaves no relay when the host is gone",
        seen: ["bound"],
      },
    ])("$name", async ({ host, seen }) => {
      const lines = await startUnder(host);

      expect(lines).toStrictEqual(seen);

      await expect(againstSpec(host, lines)).resolves.toStrictEqual({
        kind: "matches",
      });
    });
  }
);
