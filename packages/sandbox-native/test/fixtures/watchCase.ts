import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { nativeSandbox } from "../platform.test-utils.ts";

const onHost = async <A, E>(
  effect: Effect.Effect<A, E, FileSystem.FileSystem>
) => await Effect.runPromise(effect.pipe(Effect.provide(NodeFileSystem.layer)));

const pause = async (milliseconds: number) => {
  await Effect.runPromise(Effect.sleep(milliseconds));
};

const root = await onHost(
  Effect.gen(function* createFolders() {
    const fs = yield* FileSystem.FileSystem;

    const folder = yield* fs.realPath(
      yield* fs.makeTempDirectory({ prefix: "seatbelt-watch-case-" })
    );

    yield* fs.makeDirectory(`${folder}/work/Se\u0301crets\u00DF`, {
      recursive: true,
    });

    yield* fs.makeDirectory(`${folder}/work/private`, { recursive: true });

    yield* fs.makeDirectory(`${folder}/work/real`, { recursive: true });

    return folder;
  })
);

const dir = `${root}/work`;

const sandbox = await nativeSandbox({
  dir,
  secrets: { deny: { files: [`${dir}/private`, `${dir}/s\u00E9cretsss`] } },
}).create({});

const whole: string[] = [];
const otherCase: string[] = [];

const watch = sandbox.fs.watch?.bind(sandbox.fs);

const watchesDenied = await Effect.runPromise(
  Effect.tryPromise(
    async () =>
      await watch?.("private", (event) => {
        whole.push(event.path);
      })
  ).pipe(Effect.isSuccess)
);

const watches = await Promise.all([
  watch?.(".", (event) => {
    whole.push(event.path);
  }),
  watch?.("REAL", (event) => {
    otherCase.push(event.path);
  }).catch(() => null),
]);

await pause(300);

await onHost(
  Effect.gen(function* writeFiles() {
    const fs = yield* FileSystem.FileSystem;

    yield* fs.writeFileString(
      `${dir}/Se\u0301crets\u00DF/name-of-a-secret`,
      "x"
    );

    yield* fs.writeFileString(`${dir}/private/denied-name`, "x");

    yield* fs.writeFileString(`${dir}/real/seen.txt`, "x");
  })
);

await pause(800);

await Promise.all(watches.map(async (handle) => await handle?.stop()));

await sandbox.destroy();

await onHost(
  Effect.gen(function* removeFolders() {
    const fs = yield* FileSystem.FileSystem;

    yield* fs.remove(root, { recursive: true });
  })
);

await Effect.runPromise(
  Console.log(
    JSON.stringify({
      deniedInOtherCase: whole.some((path) =>
        path.includes("name-of-a-secret")
      ),
      deniedName: whole.some((path) => path.includes("denied-name")),
      otherCase: otherCase.some((path) => path.endsWith("seen.txt")),
      watchesDenied,
    })
  )
);
