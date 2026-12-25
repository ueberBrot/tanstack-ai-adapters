import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as NodePath from "@effect/platform-node-shared/NodePath";
import * as NodeSocketServer from "@effect/platform-node-shared/NodeSocketServer";
import { vi } from "@effect/vitest";
import type { SandboxHandle } from "@tanstack/ai-sandbox";
import * as Arr from "effect/Array";
import { zero } from "effect/ByteSize";
import * as Cause from "effect/Cause";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Formatter from "effect/Formatter";
import { identity } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Dns from "effect/net/Dns";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Path from "effect/Path";
import * as UserDirectories from "effect/persistence/UserDirectories";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";

import { discardAll, readHead, untilClosed } from "../src/net/http/stream.ts";
import { SharedProxy } from "../src/net/sharedProxy.ts";
import { Platform } from "../src/platform/platform.ts";
import { createProvider } from "../src/sandbox/provider.ts";
import { linkLimit } from "../src/workspace/disk.ts";
import { quote } from "./native.test-utils.ts";
import { isLinux, native } from "./platform.test-utils.ts";
import type { NativeSandboxOptions } from "./platform.test-utils.ts";

export const folderInfo = {
  type: "Directory",
  atime: Option.none(),
  birthtime: Option.none(),
  blksize: Option.none(),
  blocks: Option.none(),
  dev: 1n,
  gid: Option.none(),
  ino: Option.none(),
  mode: 0o4_0755,
  mtime: Option.none(),
  nlink: Option.none(),
  rdev: Option.none(),
  size: zero,
  uid: Option.none(),
} satisfies FileSystem.File.Info;

export type UpstreamEvent =
  | { readonly _tag: "Closed"; readonly path: string }
  | { readonly _tag: "Received"; readonly head: string; readonly path: string };

export const UpstreamEvents = Data.taggedEnum<UpstreamEvent>();

const response = (body: string) =>
  [
    "HTTP/1.1 200 OK",
    "Content-Type: text/plain",
    `Content-Length: ${new TextEncoder().encode(body).length}`,
    "Connection: close",
    "",
    body,
  ].join("\r\n");

const serve =
  (body: string, events: Queue.Queue<UpstreamEvent>) =>
  (socket: Socket.Socket) =>
    Effect.scoped(
      Effect.gen(function* answer() {
        const pull = untilClosed(yield* Socket.readerBytes(socket));
        const received = yield* readHead(pull, 65_536);

        if (Option.isNone(received)) {
          return;
        }

        const { head } = received.value;
        const path = head.split(" ").at(1) ?? "/";

        yield* Queue.offer(events, UpstreamEvents.Received({ head, path }));

        if (path.endsWith("/hold")) {
          yield* discardAll(pull);

          yield* Queue.offer(events, UpstreamEvents.Closed({ path }));

          return;
        }

        yield* socket.writer.pipe(
          Effect.flatMap((writer) => writer.write(response(body))),
          Effect.scoped
        );
      })
    ).pipe(Effect.ignore);

export const startUpstream = Effect.fnUntraced(function* startUpstream(
  host: string,
  body: string,
  wantedPort?: number
) {
  const scope = yield* Scope.make();

  const close = Scope.close(scope, Exit.void);

  yield* Effect.addFinalizer(() => close);

  const started = Effect.gen(function* listen() {
    const events = yield* Queue.unbounded<UpstreamEvent>();

    const server = yield* NodeSocketServer.make(
      host.startsWith("/")
        ? { allowHalfOpen: true, path: host }
        : { allowHalfOpen: true, port: wantedPort ?? 0, host }
    );

    yield* Effect.forkScoped(server.run(serve(body, events)));

    return {
      events,
      port: NetAddress.isUnixPathAddress(server.address)
        ? 0
        : server.address.port,
    };
  });

  const { events, port } = yield* started.pipe(Scope.provide(scope));

  return { close, port, next: Queue.take(events), seen: Queue.size(events) };
});

const plainHttp = "http";

export const looseRecord = JSON.stringify({
  network: true,
  root: "/nowhere",
  workspaceRoot: "/workspace",
  writeWorkspace: true,
});

export const rewriteRecord = (root: string) =>
  native.writeRecord(quote(root), looseRecord);

const tunnelScript = `
const [proxy, through, url, marker] = process.argv.slice(1);
const { hostname, port } = new URL(proxy);
const socket = require("net").connect(Number(port), hostname, () => {
  socket.write("CONNECT " + through + " HTTP/1.1\\r\\nHost: " + through + "\\r\\n\\r\\n" +
    "GET " + url + " HTTP/1.1\\r\\nHost: " + new URL(url).host + "\\r\\nConnection: close\\r\\n\\r\\n");
});
let received = "";
socket.on("data", (chunk) => { received += chunk; });
socket.on("error", (error) => { console.log("error", error.code); });
socket.on("close", () => {
  console.log(received.split("\\r\\n")[0] + (received.includes(marker) ? " reached" : " blocked"));
});`;

export const tunnelThrough = (through: string, url: string, marker: string) =>
  [
    "node -e",
    quote(tunnelScript),
    '"$HTTP_PROXY"',
    quote(through),
    quote(url),
    quote(marker),
  ].join(" ");

const hostLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);

export const hostWithCommands = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(hostLayer)
);

export const hostWithPlatform = native.layer.pipe(
  Layer.provide(UserDirectories.layer),
  Layer.provideMerge(hostWithCommands)
);

export const sandboxResolving = (
  hosts: Readonly<Record<string, readonly string[]>>,
  options: NativeSandboxOptions
) =>
  createProvider(
    native.name,
    Layer.mergeAll(
      native.layer,
      SharedProxy.layerWith({
        resolver: Effect.fromResult(Dns.makeStatic({ hosts })).pipe(
          Effect.orDie
        ),
      })
    ),
    Result.getOrThrow(native.decodeOptions(options))
  );

export const recordOf = (root: string) =>
  ChildProcessSpawner.ChildProcessSpawner.pipe(
    Effect.flatMap((spawner) =>
      spawner.string(
        ChildProcess.make("/bin/sh", [
          "-c",
          native.readRecord('"$1"'),
          "sh",
          root,
        ])
      )
    ),
    Effect.provide(hostWithCommands)
  );

export const onHost = <A, E>(
  effect: Effect.Effect<A, E, Layer.Success<typeof hostWithPlatform>>
) => effect.pipe(Effect.provide(hostWithPlatform));

export const textOf = async (output: AsyncIterable<string>) => {
  let text = "";

  for await (const part of output) {
    text += part;
  }

  return text;
};

export const writeRecordOf = (root: string) =>
  onHost(
    Platform.use(({ record }) =>
      record.write({
        adapter: Option.none(),
        dir: Option.none(),
        mount: "Clone",
        network: true,
        removeOnDestroy: true,
        rootFolder: { born: 3, device: 1n, inode: 2n },
        sourceDir: Option.none(),
        workspace: `${root}/workspace`,
        workspaceFolder: { born: 3, device: 1n, inode: 2n },
        workspaceRoot: "/workspace",
        writeWorkspace: true,
        root,
      })
    )
  );

export const chainOfLinks = Effect.fnUntraced(function* chain(
  target: string,
  link: string,
  count = linkLimit + 1
) {
  const fs = yield* FileSystem.FileSystem;

  const links = [...Arr.makeBy(count - 1, (index) => `${link}${index}`), link];

  yield* Effect.forEach(
    Arr.zip([target, ...links], links),
    ([to, at]) => fs.symlink(to, at),
    { discard: true }
  );
});

const hdiutil = (args: readonly string[]) =>
  ChildProcess.make("/usr/bin/hdiutil", args).pipe(
    Effect.flatMap((handle) =>
      Effect.all(
        {
          code: handle.exitCode,
          output: Stream.mkString(Stream.decodeText(handle.all)),
        },
        { concurrency: "unbounded" }
      )
    ),
    Effect.filterOrFail(
      ({ code }) => code === 0,
      ({ code, output }) =>
        new Error(`hdiutil ${args.join(" ")} exited with ${code}: ${output}`)
    ),
    Effect.scoped
  );

const diskImage = (format: string) =>
  Effect.gen(function* attachVolume() {
    const fs = yield* FileSystem.FileSystem;

    const folder = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "seatbelt-volume-" })
    );

    const image = `${folder}/volume.dmg`;
    const mount = `${folder}/mount`;

    yield* fs.makeDirectory(mount);

    yield* hdiutil([
      "create",
      "-size",
      "16m",
      "-fs",
      format,
      "-volname",
      "seatbelt",
      "-o",
      image,
    ]);

    const detach = Effect.ignore(hdiutil(["detach", "-force", mount]));

    yield* Effect.acquireRelease(
      hdiutil(["attach", "-nobrowse", "-mountpoint", mount, image]).pipe(
        Effect.onInterrupt(() => detach)
      ),
      () => detach,
      { interruptible: true }
    );

    return mount;
  }).pipe(Effect.provide(hostWithCommands));

export const exFatVolume = diskImage("ExFAT");

export const caseSensitiveVolume = isLinux
  ? FileSystem.FileSystem.pipe(
      Effect.flatMap((fs) =>
        fs
          .makeTempDirectoryScoped({ prefix: "seatbelt-volume-" })
          .pipe(Effect.flatMap(fs.realPath))
      ),
      Effect.provide(hostLayer)
    )
  : diskImage("Case-sensitive APFS");

export const fileOf = (url: URL) =>
  Path.Path.pipe(
    Effect.flatMap((path) => path.fromFileUrl(url)),
    Effect.provide(NodePath.layer)
  );

export const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
};

export const stopProcess = (pid: number) => {
  if (isRunning(pid)) {
    process.kill(pid, "SIGKILL");
  }
};

export const withHostFileSystem = <A, E, R>(
  effect: Effect.Effect<A, E, R | FileSystem.FileSystem | Path.Path>
) => effect.pipe(Effect.provide(hostLayer));

export const processId = (text: string) => {
  const pid = Number(text.trim());

  if (!Number.isSafeInteger(pid) || pid <= 0) {
    throw new Error(`not a process id: ${JSON.stringify(text)}`);
  }

  return pid;
};

const foldersWithIdInNamespace = `awk 'BEGIN {
  for (i = 2; i < ARGC; i++) {
    file = ARGV[i] "/status"
    while ((getline line < file) > 0) {
      count = split(line, ids)
      if (ids[1] == "NSpid:" && count > 2 && ids[count] == ARGV[1]) print ARGV[i]
    }
    close(file)
  }
}' "$2" /proc/[0-9]*`;

const processesWithIdInNamespace = [
  `for folder in $(${foldersWithIdInNamespace}); do`,
  "  for attempt in 1 2 3 4 5 6 7 8 9 10; do",
  '    environ="$(tr "\\0" "\\n" < "$folder/environ")" || break',
  '    [ -n "$environ" ] && break',
  "    sleep 0.05",
  "  done",
  '  case "$environ" in *"$1"*) basename "$folder" ;; esac',
  "done 2>/dev/null; :",
].join("\n");

export const hostPidsOf = Effect.fnUntraced(function* hostPidsOf(
  box: SandboxHandle,
  text: string
) {
  const pid = processId(text);

  if (!isLinux) {
    return [pid];
  }

  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const found = yield* spawner.string(
    ChildProcess.make("/bin/sh", [
      "-c",
      processesWithIdInNamespace,
      "sh",
      box.id,
      String(pid),
    ])
  );

  return found.split("\n").filter(Boolean).map(processId);
}, Effect.provide(hostWithCommands));

export const stopWhenScopeCloses = <E, R>(
  started: Effect.Effect<readonly number[], E, R>
) =>
  Effect.acquireRelease(started, (pids) =>
    Effect.forEach(
      pids,
      (pid) =>
        Effect.sync(() => {
          stopProcess(pid);
        }),
      { discard: true }
    )
  );

export const destroyWhenScopeCloses = <
  A extends { readonly destroy: () => Promise<void> } | null | undefined,
>(
  made: () => Promise<A>
) =>
  Effect.acquireRelease(Effect.promise(made), (box) =>
    Effect.promise(async () => {
      await box?.destroy();
    })
  );

export const destroyAll = (
  boxes: readonly (
    | { readonly destroy: () => Promise<void> }
    | null
    | undefined
  )[]
) =>
  Effect.promise(async () => {
    await Promise.all(
      boxes.map(async (box) => {
        await box?.destroy();
      })
    );
  });

export const spyOnConsoleLog = Effect.acquireRelease(
  Effect.sync(() => vi.spyOn(console, "log")),
  (spy) =>
    Effect.sync(() => {
      spy.mockRestore();
    })
);

const leaveTheGroupCommand = (script: string) =>
  `perl -MPOSIX -e 'my $c = fork; if ($c) { waitpid($c, 0); exit } POSIX::setsid(); my $g = fork; if ($g) { print $g; exit } open STDOUT, ">", "/dev/null"; open STDERR, ">", "/dev/null"; exec "/bin/sh", "-c", $ARGV[0]' ${quote(script)} < /dev/null`;

export const leaveTheGroup = (box: SandboxHandle, script: string) =>
  stopWhenScopeCloses(
    Effect.promise(
      async () => await box.process.exec(leaveTheGroupCommand(script))
    ).pipe(Effect.flatMap(({ stdout }) => hostPidsOf(box, stdout)))
  );

export const median = (values: readonly number[]) => {
  const sorted = Arr.sort(values, Order.Number);
  const lower = sorted[Math.floor((sorted.length - 1) / 2)] ?? 0;
  const upper = sorted[Math.ceil((sorted.length - 1) / 2)] ?? 0;

  return (lower + upper) / 2;
};

export const plainHttpUrl = (authority: string, path = "/") =>
  `${plainHttp}://${authority}${path}`;

export const readAll = (chunks: AsyncIterable<string>) =>
  Stream.mkString(Stream.fromAsyncIterable(chunks, identity));

export const abortOnceFolderAppears = Effect.fnUntraced(function* watchBase(
  base: string,
  controller: AbortController
) {
  const listBase = FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) => fs.readDirectory(base))
  );

  const before = new Set(yield* onHost(listBase));

  const polling = yield* Effect.forkScoped(
    listBase.pipe(
      Effect.repeat({
        schedule: Schedule.spaced("1 millis"),
        until: (names) => names.some((name) => !before.has(name)),
      }),
      Effect.andThen(
        Effect.sync(() => {
          controller.abort(new Error("the sandbox folder appeared"));
        })
      ),
      Effect.provide(hostLayer)
    )
  );

  return Fiber.interrupt(polling);
});

const lastSeen = <A>(seen: Option.Option<A>) =>
  Option.match(seen, {
    onNone: () => "none",
    onSome: (value) => Formatter.format(value),
  });

const lastFailure = <E>(failure: Option.Option<Cause.Cause<E>>) =>
  Option.match(failure, {
    onNone: () => "none",
    onSome: Cause.pretty,
  });

interface Polled<A, E> {
  readonly failure: Option.Option<Cause.Cause<E>>;
  readonly value: Option.Option<A>;
}

export const eventually = Effect.fnUntraced(function* eventually<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  done: (value: A) => boolean,
  timeout: Duration.Input
) {
  const last = yield* Ref.make<Polled<A, E>>({
    failure: Option.none(),
    value: Option.none(),
  });

  return yield* effect.pipe(
    Effect.tap((value) =>
      Ref.update(last, (polled) => ({ ...polled, value: Option.some(value) }))
    ),
    Effect.tapCause((cause) =>
      Ref.update(last, (polled) => ({ ...polled, failure: Option.some(cause) }))
    ),
    Effect.retry(Schedule.spaced("50 millis")),
    Effect.repeat({ schedule: Schedule.spaced("50 millis"), until: done }),
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () =>
        Ref.get(last).pipe(
          Effect.flatMap(({ failure, value }) =>
            Effect.die(
              new Error(
                `no value met the condition within ${Duration.format(Duration.fromInputUnsafe(timeout))}; the last value was ${lastSeen(value)}; the last failure was ${lastFailure(failure)}`
              )
            )
          )
        ),
    })
  );
});

export const inSequence = async <A>(
  times: number,
  step: (run: number) => Promise<A>
): Promise<A[]> => {
  if (times <= 0) {
    return [];
  }

  const earlier = await inSequence(times - 1, step);

  return [...earlier, await step(times - 1)];
};

export const providerWith = (
  change: (platform: Platform["Service"]) => Partial<Platform["Service"]>,
  options: NativeSandboxOptions = {}
) =>
  createProvider(
    native.name,
    Layer.effect(
      Platform,
      Platform.useSync((platform) =>
        Platform.of({ ...platform, ...change(platform) })
      )
    ).pipe(Layer.provide(native.layer)),
    Result.getOrThrow(native.decodeOptions(options))
  );
