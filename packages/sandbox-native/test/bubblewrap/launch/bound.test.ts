import { afterAll, describe, expect, it } from "@effect/vitest";
import { uuidV4Unsafe } from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Stream from "effect/Stream";
import { createCoverageTracker, createTrace } from "vitest-spock";
import { runSpockTrace } from "vitest-spock/node";

import { launch } from "../../../src/bubblewrap/launch.ts";
import { throughRelay } from "../../../src/bubblewrap/relay.ts";
import { answerStart } from "../../../src/bubblewrap/start.ts";
import { isLinux, isSupported } from "../../platform.test-utils.ts";
import {
  eventually,
  hostWithCommands,
  onHost,
} from "../../sandbox.test-utils.ts";
import { sh, visibleFolder } from "../linux.test-utils.ts";

const repository = new URL("../../../../..", import.meta.url).pathname;

const coverage = createCoverageTracker();

const slowInit = (patience: number) => [
  "--as-pid-1",
  "/bin/sh",
  "-c",
  [
    'echo begun; "$@" &',
    'n=0; while [ "$n" -lt 200000 ]; do n=$((n + 1)); done; echo bound; wait',
    'n=0; while sleep 0.05; set -- /proc/[0-9]*; [ "$#" -gt 1 ]; do n=$((n + 1)); [ "$n" -lt "$0" ] || { echo left; exit; }; done',
  ].join("\n"),
  String(patience),
];

const hostThatHears = (then: string) =>
  [
    'mkfifo "$folder/go"',
    `{ until grep -q ok "$out"; do sleep 0.02; done; sleep 0.1; ${then}; } >"$folder/go" 2>/dev/null &`,
    '"$@" 3>/dev/null 4<"$folder/args" 5>>"$out" 6<"$folder/go" >>"$out" 2>&1',
  ].join("\n");

const hosts = {
  closed:
    '{ sleep 0.1; "$@" 3>/dev/null 4<"$folder/args" 5>&1 6</dev/null >>"$out" 2>&5; } | true',
  dying: hostThatHears('echo closed >>"$out"'),
  living: hostThatHears('echo answer >>"$out"; echo go'),
};

type Host = keyof typeof hosts;

interface Place {
  readonly command?: string;
  readonly extra?: readonly string[];
  readonly patience?: number;
  readonly shell?: readonly string[];
}

const slowLaunch = ({
  command = "echo ran",
  extra = [],
  patience = 20,
  shell = ["/bin/sh"],
}: Place = {}) =>
  Effect.gen(function* launchWithSlowInit() {
    const { argv, options } = yield* launch({
      extra,
      plan: {
        allowWrite: [],
        everything: true,
        hostPath: "/usr/bin",
        waypoints: [],
        otherSandboxes: [],
        readable: [],
        sockets: ["/"],
        unreadable: [],
        writable: [],
        writeDenied: { except: [], paths: [], patterns: [], roots: [] },
      },
      script: (guard, started) =>
        throughRelay(guard, started, command, false, []),
      surroundings: { cwd: "/", env: {} },
    });

    const args = yield* Stream.mkString(
      Stream.decodeText(options.additionalFds.fd4.stream)
    );

    const script = argv.indexOf("/bin/sh");

    return {
      args: args.replace("--die-with-parent\0", ""),
      argv: [
        ...argv.slice(0, script),
        ...slowInit(patience),
        ...shell,
        ...argv.slice(script + 1),
      ],
      options,
    };
  }).pipe(Effect.scoped);

const startUnder = Effect.fnUntraced(function* startUnder(
  host: string,
  place?: Place
) {
  const { args, argv } = yield* onHost(slowLaunch(place));

  const folder = yield* visibleFolder;

  yield* onHost(
    FileSystem.FileSystem.pipe(
      Effect.flatMap((fs) => fs.writeFileString(`${folder}/args`, args))
    )
  );

  const output = yield* sh(
    `folder="$1"; out="$1/out"; shift\n${host}\ncat "$out"`,
    [folder, ...argv]
  );

  return output
    .split("\n")
    .filter((line) => /^(?:answer|bound|closed|left|ok|ran)$/u.test(line));
});

const underEachHost = (shell: readonly string[]) =>
  Effect.all(
    {
      closed: startUnder(hosts.closed, { shell }),
      living: startUnder(hosts.living, { shell }),
    },
    { concurrency: "unbounded" }
  );

const onlyForTheLiving = {
  closed: ["bound"],
  living: ["bound", "ok", "answer", "ran", "left"],
};

const startOfTrace = () =>
  createTrace({
    host: true,
    init: "Starting",
    let_go: false,
    open: true,
    outer: "Starting",
    relay: false,
    script: "NotYet",
    signalled: false,
    stopped: false,
  });

const outcomeOf = async (
  model: string,
  trace: ReturnType<typeof startOfTrace>
) => {
  const report = await runSpockTrace(
    {
      model,
      ndjson: trace.toNdjson(),
      spec: "spec/sandbox_native/start.spock",
    },
    { rootDir: repository }
  );

  coverage.record(report, trace.lines());

  return report.outcome;
};

const againstSpec = async (host: Host, seen: readonly string[]) => {
  const trace = startOfTrace();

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

  return await outcomeOf("start", trace);
};

const processesWith = (marker: string) =>
  sh(`pgrep -fc "[${marker.slice(0, 1)}]${marker.slice(1)}"`).pipe(
    Effect.map(Number)
  );

const stopAfter = (line: string, marker: string) =>
  Effect.gen(function* stopWhenSeen() {
    const {
      args,
      argv: [program = "", ...rest],
      options,
    } = yield* slowLaunch({ command: `echo ${marker}`, patience: 200 });

    const handle = yield* ChildProcess.make(program, rest, {
      ...options,
      additionalFds: {
        ...options.additionalFds,
        fd4: { stream: Stream.encodeText(Stream.make(args)), type: "input" },
      },
    });

    yield* Effect.forkScoped(answerStart(handle));

    const seen = yield* handle.stdout.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.takeUntil((said) => said === line),
      Stream.runCollect
    );

    return { before: yield* processesWith(marker), seen };
  }).pipe(Effect.scoped, Effect.provide(hostWithCommands));

const hasBash =
  isLinux &&
  (await Effect.runPromise(sh('command -v "$1"', ["/bin/bash"]))) !== "";

const hasBusybox =
  isLinux &&
  (await Effect.runPromise(sh('command -v "$1"', ["/bin/busybox"]))) !== "";

describe.skipIf(!isSupported)("cancelling a pending Bubblewrap startup", () => {
  it.live("kills the waiting process before its process scope closes", () =>
    Effect.gen(function* cancelStartup() {
      const handle = yield* ChildProcess.make("/bin/sleep", ["30"], {
        additionalFds: { fd5: { type: "output" }, fd6: { type: "input" } },
      });

      expect(yield* handle.isRunning).toBeTruthy();

      yield* Effect.scoped(
        Effect.forkScoped(answerStart(handle), { startImmediately: true })
      );

      expect(yield* handle.isRunning).toBeFalsy();

      expect(yield* handle.exitStatus).toHaveProperty("signal", "SIGKILL");
    }).pipe(Effect.provide(hostWithCommands))
  );
});

describe.skipIf(!isLinux)(
  "the start of a command against spec/sandbox_native/start.spock",
  () => {
    afterAll(() => {
      const { leafActions } = coverage.snapshot();

      coverage.assertCoverage({
        requireActions: leafActions.filter(
          (name) => !["Start::fail_outer", "Start::signal"].includes(name)
        ),
      });
    });

    it.live.each<{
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
    ])(
      "$name",
      Effect.fnUntraced(function* test({ host, seen }) {
        const lines = yield* startUnder(hosts[host]);

        expect(lines).toStrictEqual(seen);

        expect(
          yield* Effect.promise(async () => await againstSpec(host, lines))
        ).toStrictEqual({
          kind: "matches",
        });
      })
    );

    it.live.each(["begun", "bound"])(
      "leaves nothing when the host stops the start after init said %s",
      Effect.fnUntraced(function* leavesNothingWhenThe(line) {
        const marker = `stopped-${uuidV4Unsafe()}`;

        const { before, seen } = yield* stopAfter(line, marker);

        expect(seen.at(-1)).toBe(line);

        expect(before).toBeGreaterThan(0);

        expect(
          yield* eventually(
            processesWith(marker),
            (count) => count === 0,
            "4 seconds"
          )
        ).toBe(0);

        const trace = startOfTrace()
          .step("bind_outer")
          .step("let_init_go")
          .step("start_script");

        if (line === "bound") {
          trace.step("bind_init", [], { init: "Bound" });
        }

        trace.step("stop", [], { outer: "Gone" });

        trace.saw({ init: "Gone", relay: false, script: "Ended" });

        expect(
          yield* Effect.promise(
            async () => await outcomeOf("stopped_start", trace)
          )
        ).toStrictEqual({
          kind: "matches",
        });
      })
    );

    it.live.skipIf(!hasBash)(
      "runs the command for a host that lives, and runs no command and leaves no relay when the host is gone, when /bin/bash is the shell",
      Effect.fnUntraced(function* runsOnlyForTheLiving() {
        expect(yield* underEachHost(["/bin/bash"])).toStrictEqual(
          onlyForTheLiving
        );
      })
    );

    it.live.skipIf(!hasBusybox)(
      "runs the command for a host that lives, and runs no command and leaves no relay when the host is gone, when /bin/busybox is the shell",
      Effect.fnUntraced(function* runsOnlyForTheLiving() {
        expect(yield* underEachHost(["/bin/busybox", "sh"])).toStrictEqual(
          onlyForTheLiving
        );
      })
    );

    it.live(
      "runs no command when the script cannot see whether init ends with bwrap",
      Effect.fnUntraced(function* runsNoCommandWhen() {
        expect(
          yield* startUnder(
            '"$@" 3>/dev/null 4<"$folder/args" 5>>"$out" 6<"$folder/args" >>"$out" 2>&1',
            { extra: ["--tmpfs", "/proc/1"] }
          )
        ).toStrictEqual(["bound"]);
      })
    );
  }
);
