import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { isLinux } from "../../platform.test-utils.ts";
import { runtimes } from "../../runtimes.test-utils.ts";
import {
  ready,
  runTest,
  watchActingAfterOpen,
  watchWith,
} from "./watcher.test-utils.ts";

const inject = Effect.fnUntraced(function* injectRead(
  command: string,
  body: string
) {
  const fs = yield* FileSystem.FileSystem;
  const aside = yield* fs.makeTempDirectoryScoped();
  const folder = yield* fs.makeTempDirectoryScoped();
  const script = `${aside}/inject.cjs`;
  const log = `${aside}/closed`;

  yield* fs.writeFileString(
    script,
    `const fs = require("node:fs");
    const read = fs.readSync;
    const close = fs.closeSync;
    fs.readSync = (fd, buffer, ...args) => {
      if (fs.readlinkSync("/proc/self/fd/" + fd) !== "anon_inode:inotify") {
        return read(fd, buffer, ...args);
      }
      fs.readSync = read;
      fs.closeSync = (other) => {
        close(other);
        if (other === fd) fs.appendFileSync(${JSON.stringify(log)}, "closed");
      };
      ${body}
    };`
  );

  const watching = yield* watchWith([command, "-r", script], folder);

  yield* watching.until(ready);

  return { ...watching, closed: fs.readFileString(log), folder };
});

describe.skipIf(!isLinux).each(runtimes.filter(({ name }) => name === "Bun"))(
  "Bun inotify",
  ({ command }) => {
    it.live(
      "recovers when inotify loses permission between open and registration",
      Effect.fnUntraced(function* deniedWatch() {
        const seen = yield* runTest(
          Effect.gen(function* revoke() {
            const fs = yield* FileSystem.FileSystem;
            const folder = yield* fs.makeTempDirectoryScoped();

            const watching = yield* watchActingAfterOpen(
              command,
              folder,
              "fs.chmodSync(path, 0);"
            );

            yield* watching.until(ready);

            yield* fs.makeDirectory(`${folder}/x`);

            yield* watching.until("x");

            yield* fs.chmod(`${folder}/x`, 0o700);

            yield* fs.writeFileString(`${folder}/x/file`, "");

            return yield* watching.until("x/file");
          }).pipe(Effect.timeout("2 seconds"))
        );

        expect(seen).toContain("x/file");
      })
    );

    it.live.each([
      { body: "return 0;", message: "invalid inotify read" },
      { body: "return buffer.length + 1;", message: "invalid inotify read" },
      { body: "return 15;", message: "short inotify header" },
      {
        body: "buffer.writeUInt32LE(0xffffffff, 12); return 16;",
        message: "invalid inotify length",
      },
      {
        body: "buffer.writeUInt32LE(16, 12); buffer.fill(65, 16, 32); return 32;",
        message: "invalid inotify name",
      },
      {
        body: 'buffer.writeUInt32LE(16, 12); buffer.write("../x", 16); return 32;',
        message: "invalid inotify entry",
      },
      {
        body: 'throw new Error("read failed");',
        message: "read failed",
      },
    ])(
      "closes the queue and ends on $message, case %#",
      Effect.fnUntraced(function* badRead({ body, message }) {
        const outcome = yield* runTest(
          Effect.gen(function* fail() {
            const watching = yield* inject(command, body);

            return {
              code: yield* watching.exitCode,
              error: yield* watching.error,
              log: yield* watching.closed,
            };
          }).pipe(Effect.timeout("2 seconds"))
        );

        expect(outcome).toStrictEqual({
          code: 1,
          error: `Error: ${message}`,
          log: "closed",
        });
      })
    );

    it.live(
      "rebuilds the tree after overflow and discards the rest of the stale batch",
      Effect.fnUntraced(function* lostEvents() {
        const events = yield* runTest(
          Effect.gen(function* overflow() {
            const fs = yield* FileSystem.FileSystem;

            const watching = yield* inject(
              command,
              `fs.mkdirSync(process.argv[1] + "/new/deep", { recursive: true });
              buffer.writeInt32LE(-1, 0);
              buffer.writeUInt32LE(0x4000, 4);
              buffer.writeInt32LE(1, 16);
              buffer.writeUInt32LE(0x100, 20);
              buffer.writeUInt32LE(16, 28);
              buffer.write("stale", 32);
              return 48;`
            );

            yield* watching.until("new/deep");

            yield* fs.writeFileString(`${watching.folder}/new/deep/file`, "");

            yield* watching.until("new/deep/file");

            return watching.events;
          }).pipe(Effect.timeout("2 seconds"))
        );

        expect(events).not.toContain("rename stale");
      })
    );
  }
);
