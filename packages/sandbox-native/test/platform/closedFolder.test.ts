import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { closedFolder } from "../../src/platform/closedFolder.ts";
import { withHostFileSystem } from "../sandbox.test-utils.ts";
import { sh } from "../sandbox/copies/copies.test-utils.ts";

const FolderName = Schema.Array(
  Schema.Literals([
    "$(touch made)",
    "`touch made`",
    "; touch made;",
    "$HOME",
    "'",
    '"',
    "\\",
    "-R",
    " ",
    "*",
    "a",
  ])
).check(Schema.isMinLength(1), Schema.isMaxLength(4));

const lineIn = (message: string) =>
  message.slice(message.indexOf("chmod u+rwx"));

const afterTheLine = Effect.fnUntraced(
  function* runTheLine(name: string) {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const folder = `${root}/${name}`;

    yield* fs.makeDirectory(folder, { mode: 0 });

    const { message } = closedFolder("sandbox", "/denied", folder);

    yield* sh(`cd "$1" && { ${lineIn(message)}\n}`, [root]);

    const { mode } = yield* fs.stat(folder);

    return { left: yield* fs.readDirectory(root), mode: mode % 0o1000 };
  },
  Effect.scoped,
  withHostFileSystem
);

describe("the advice to open a folder", () => {
  it.live.prop(
    "opens the folder and does nothing else when a shell runs its line, for every name that a command gave the folder",
    [FolderName],
    ([parts]) => {
      const name = parts.join("");

      return afterTheLine(name).pipe(
        Effect.map((after) =>
          Equal.equals(after, { left: [name], mode: 0o700 })
        )
      );
    },
    { arbitrary: { runs: 50 } }
  );

  it.each(["\ntouch made\n", "\u0003", "\u001B[201~", "\t", "\u009B"])(
    "gives no line to paste for a folder whose name has the control character %j, which a terminal or a log acts on",
    (control) => {
      const { message } = closedFolder("sandbox", "/denied", `/dir/${control}`);

      expect(message).toContain("give your user every right on it");
      expect(message).not.toContain("chmod");
    }
  );
});
