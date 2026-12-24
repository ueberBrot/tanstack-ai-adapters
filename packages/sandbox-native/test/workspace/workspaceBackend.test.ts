import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import {
  captureSandboxCheckpoint,
  InMemorySandboxCheckpointStore,
  resolveHarnessCwd,
} from "@tanstack/ai-sandbox";
import type { SandboxHandle } from "@tanstack/ai-sandbox";
import { sandboxWorkspaceBackend } from "@tanstack/ai-sandbox/harness";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import { pipe } from "effect/Function";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";

import {
  isLinux,
  isSupported,
  native,
  nativeSandbox,
} from "../platform.test-utils.ts";
import { hostWithCommands } from "../sandbox.test-utils.ts";

const rootOf = (handle: SandboxHandle) => handle.workspaceRoot ?? "/workspace";

describe.skipIf(!isSupported)(
  "TanStack's workspace backend over a sandbox",
  () => {
    let box: SandboxHandle;

    beforeAll(async () => {
      box = await nativeSandbox().create({});

      await box.process.exec(
        "umask 022; mkdir -p sub; printf 12345 > sub/a.txt; chmod 640 sub/a.txt; chmod 750 sub; ln -s sub/a.txt link; ln -s missing dangling"
      );
    });

    afterAll(async () => {
      await box.destroy();
    });

    it("reports files, folders, links and missing paths through fs.lstat", async () => {
      const lstat = box.fs.lstat?.bind(box.fs);

      expect(lstat).toBeDefined();

      const results = await Promise.all(
        ["sub/a.txt", "sub", "link", "missing"].map(
          async (path) => await lstat?.(path)
        )
      );

      expect(results).toStrictEqual([
        { mode: 0o10_0640, size: 5, type: "file" },
        { mode: 0o4_0750, type: "dir" },
        { mode: native.linkMode, type: "symlink" },
        undefined,
      ]);
    });

    it("gives undefined from fs.lstat only for a missing path, also when the name reads like an error, and fails below a file", async () => {
      const message = "No such file or directory";

      await box.fs.write("data", "x");

      await expect(box.fs.lstat?.(message)).resolves.toBeUndefined();

      await expect(box.fs.lstat?.(`data/${message}`)).rejects.toThrow(
        /Not a directory/u
      );
    });

    it("reports a refused write inside the workspace as a failed write, not as a path outside it", async () => {
      await box.process.exec(
        `echo kept > locked && ${native.protect("locked")}`
      );

      try {
        await expect(box.fs.write("locked", "x")).rejects.toThrow(
          new RegExp(
            `^${native.name}: write "locked" failed: .*(?:${native.refused.write.source})$`,
            "u"
          )
        );
      } finally {
        await box.process.exec(native.unprotect("locked"));
      }
    });

    it("reads and writes a file whose name starts with two dots, and refuses a path above the workspace", async () => {
      await box.fs.write("..env", "KEY=value");

      await expect(box.fs.read("..env")).resolves.toBe("KEY=value");

      await expect(box.fs.read("sub/..hidden/../a.txt")).resolves.toBe("12345");

      await expect(box.fs.read("../x")).rejects.toThrow(/outside/u);

      await expect(box.fs.exists("..")).resolves.toBeFalsy();

      await expect(box.fs.write("sub/../../x", "x")).rejects.toThrow(
        /outside/u
      );
    });

    it.each(["/workspace//sub/a.txt", "/workspace/sub//a.txt", "//sub/a.txt"])(
      "reads %s, where slashes follow each other, as the path with one slash",
      async (path) => {
        await expect(box.fs.read(path)).resolves.toBe("12345");
      }
    );

    it("gives stat and realpath of files and links", async () => {
      const backend = sandboxWorkspaceBackend(box);

      await expect(
        Promise.all([
          backend.stat("/workspace/sub/a.txt"),
          backend.stat("/workspace/sub"),
          backend.stat("/workspace/link"),
          backend.stat("/workspace/dangling"),
          backend.realpath("/workspace/link"),
        ])
      ).resolves.toStrictEqual([
        { mtimeMs: 0, size: 5, type: "file" },
        { mtimeMs: 0, size: 0, type: "dir" },
        { mtimeMs: 0, size: 5, type: "file" },
        undefined,
        "/workspace/sub/a.txt",
      ]);
    });

    it("maps a path in the real workspace onto itself, as handle.workspaceRoot gives it", async () => {
      await box.fs.write(`${box.workspaceRoot}/c.txt`, "at the root");

      const [read, cwd, subCwd] = await Promise.all([
        box.process.exec("cat c.txt"),
        box.process.exec("pwd -P", { cwd: resolveHarnessCwd(box) }),
        box.process.exec("pwd -P", {
          cwd: resolveHarnessCwd(box, "/workspace/sub"),
        }),
      ]);

      expect([read.stdout, cwd.stdout, subCwd.stdout]).toStrictEqual([
        "at the root",
        `${box.workspaceRoot}\n`,
        `${box.workspaceRoot}/sub\n`,
      ]);
    });

    it("captures a checkpoint at handle.workspaceRoot with TanStack's checkpoint helper", async () => {
      const blobs = {
        get: async () => await Promise.resolve(null),
        head: async () => await Promise.resolve(null),
        put: async () => {
          await Promise.resolve();
        },
      };

      const source = await nativeSandbox().create({});

      try {
        await source.process.exec(
          "mkdir sub; echo a > sub/a.txt; ln -s sub/a.txt link"
        );

        const checkpoint = await captureSandboxCheckpoint({
          blobs,
          checkpoints: new InMemorySandboxCheckpointStore(),
          handle: source,
          threadId: "thread",
          workspaceRoot: rootOf(source),
        });

        expect(
          checkpoint.files.map(({ kind, path }) => `${kind} ${path}`).toSorted()
        ).toStrictEqual(["file sub/a.txt", "symlink link"]);
      } finally {
        await source.destroy();
      }
    });
  }
);

const EntryName = Schema.Literals(["a", "b c", "line\nbreak", "ü", "-x", "*"]);

const Listing = Schema.Array(
  Schema.Struct({
    kind: Schema.Literals(["file", "folder", "link to file", "link to folder"]),
    name: EntryName,
  })
);

const Written = Schema.Struct({
  bytes: Schema.Uint8Array,
  folders: Schema.Array(Schema.Literals(["kept", "new", "b c"])).check(
    Schema.isMaxLength(3)
  ),
});

const Text = Schema.Array(
  Schema.Union([
    Schema.Literals(["\uFEFF", "\0", "\r\n", "ü", "\u{1F600}"]),
    Schema.String.check(Schema.makeFilter((text) => text.isWellFormed())),
  ])
);

const Kind = Schema.Literals([
  "missing",
  "file",
  "empty folder",
  "full folder",
]);

const Changed = Schema.Struct({
  change: Schema.Literals(["mkdir", "remove", "rename"]),
  from: Kind,
  to: Schema.Union([Kind, Schema.Literal("same path")]),
});

const linesOf = (
  listing: readonly Readonly<Record<"name" | "path" | "type", string>>[]
) =>
  listing
    .map(({ name, path, type }) => `${type} ${name} ${path}`)
    .toSorted()
    .join("\0");

const contentOf = (at: string) => at.slice(at.lastIndexOf("/"));

const place = Effect.fnUntraced(function* placeEntry(
  at: string,
  kind: typeof Kind.Type
) {
  const fs = yield* FileSystem.FileSystem;

  if (kind === "file") {
    yield* fs.writeFileString(at, contentOf(at));
  } else if (kind !== "missing") {
    yield* fs.makeDirectory(at);
  }

  if (kind === "full folder") {
    yield* fs.writeFileString(`${at}/inside`, contentOf(at));
  }
});

const entryOf = (fs: FileSystem.FileSystem, folder: string, name: string) =>
  fs.readFileString(`${folder}/${name}`).pipe(
    Effect.map((text) => `${name}=${text}`),
    Effect.orElseSucceed(() => name)
  );

const treeOf = Effect.fnUntraced(function* readTree(folder: string) {
  const fs = yield* FileSystem.FileSystem;
  const names = yield* fs.readDirectory(folder, { recursive: true });

  const entries = yield* pipe(
    Arr.sort(names, Order.String),
    Effect.forEach((name) => entryOf(fs, folder, name))
  );

  return entries.join("\0");
});

const casesPerRun = 8;

describe.skipIf(!isSupported)("fs.list and fs.write of a sandbox", () => {
  let box: SandboxHandle;
  let dir = "";
  let cases = 0;

  beforeAll(
    Effect.fnUntraced(function* setUp() {
      dir = yield* Effect.gen(function* makeDir() {
        const fs = yield* FileSystem.FileSystem;

        return yield* fs.realPath(
          yield* fs.makeTempDirectory({ prefix: "seatbelt-fs-" })
        );
      }).pipe(Effect.provide(hostWithCommands));

      yield* Effect.addFinalizer(() =>
        Effect.gen(function* removeDir() {
          const fs = yield* FileSystem.FileSystem;

          yield* fs.remove(dir, { force: true, recursive: true });
        }).pipe(Effect.provide(hostWithCommands), Effect.orDie)
      );

      box = yield* Effect.acquireRelease(
        Effect.promise(async () => await nativeSandbox({ dir }).create({})),
        (made) =>
          Effect.promise(async () => {
            await made.destroy();
          })
      );
    })
  );

  const nextCase = () => {
    cases += 1;

    return `case-${cases}`;
  };

  const lists = (generated: typeof Listing.Type) =>
    Effect.gen(function* listFolder() {
      const entries = [
        ...new Map(generated.map((entry) => [entry.name, entry])).values(),
      ];

      const fs = yield* FileSystem.FileSystem;
      const folder = nextCase();
      const host = `${dir}/${folder}`;

      yield* fs.makeDirectory(`${host}/target-folder`, { recursive: true });

      yield* fs.writeFileString(`${host}/target-file`, "x");

      const listed = `${folder}/listed`;

      yield* fs.makeDirectory(`${dir}/${listed}`);

      for (const { kind, name } of entries) {
        const at = `${dir}/${listed}/${name}`;

        if (kind === "file") {
          yield* fs.writeFileString(at, "x");
        } else if (kind === "folder") {
          yield* fs.makeDirectory(at);
        } else {
          yield* fs.symlink(
            `${host}/${kind === "link to file" ? "target-file" : "target-folder"}`,
            at
          );
        }
      }

      const got = yield* Effect.promise(
        async () =>
          await Promise.all([box.fs.list(listed), box.fs.list(`${listed}/`)])
      );

      const expected = entries.map(({ kind, name }) => ({
        path: `${listed}/${name}`,
        type: kind === "folder" ? "dir" : "file",
        name,
      }));

      return got.every((listing) => linesOf(listing) === linesOf(expected));
    });

  const writes = ({ bytes, folders }: typeof Written.Type) =>
    Effect.gen(function* writeFile() {
      const fs = yield* FileSystem.FileSystem;
      const folder = nextCase();

      yield* fs.makeDirectory(`${dir}/${folder}/kept/kept/kept`, {
        recursive: true,
      });

      const file = [folder, ...folders, "file.bin"].join("/");

      yield* Effect.promise(async () => {
        await box.fs.write(file, bytes);
      });

      const read = yield* fs.readFile(`${dir}/${file}`);

      return (
        read.length === bytes.length &&
        read.every((byte, at) => byte === bytes[at])
      );
    });

  const readsBack = (parts: typeof Text.Type) =>
    Effect.promise(async () => {
      const file = `${nextCase()}.txt`;
      const text = parts.join("");

      await box.fs.write(file, text);

      return (await box.fs.read(file)) === text;
    });

  const changes = ({ change, from, to }: typeof Changed.Type) =>
    Effect.gen(function* changeOnBoth() {
      const fs = yield* FileSystem.FileSystem;
      const folder = nextCase();
      const target = to === "same path" ? "from" : "to";

      for (const side of ["host", "box"]) {
        yield* fs.makeDirectory(`${dir}/${folder}/${side}`, {
          recursive: true,
        });

        yield* place(`${dir}/${folder}/${side}/from`, from);

        if (to !== "same path") {
          yield* place(`${dir}/${folder}/${side}/to`, to);
        }
      }

      const host = `${dir}/${folder}/host`;
      const inBox = `${folder}/box`;

      const onHost = {
        mkdir: fs.makeDirectory(`${host}/from/new`, { recursive: true }),
        remove: fs.remove(`${host}/from`, { force: true, recursive: true }),
        rename: fs.rename(`${host}/from`, `${host}/${target}`),
      }[change];

      const throughBox = {
        mkdir: async () => {
          await box.fs.mkdir(`${inBox}/from/new`);
        },
        remove: async () => {
          await box.fs.remove(`${inBox}/from`);
        },
        rename: async () => {
          await box.fs.rename(`${inBox}/from`, `${inBox}/${target}`);
        },
      }[change];

      const [expected, got] = yield* Effect.all([
        Effect.all([
          Effect.isSuccess(onHost),
          treeOf(host),
          fs.exists(`${host}/from`),
        ]),
        Effect.all([
          Effect.isSuccess(Effect.tryPromise(throughBox)),
          treeOf(`${dir}/${inBox}`),
          Effect.promise(async () => await box.fs.exists(`${inBox}/from`)),
        ]),
      ]);

      return Equal.equals(expected, got);
    });

  it.live.prop(
    "renames, removes and makes folders like the host: rename fails for a missing source and never removes the destination before it renames",
    [
      Schema.Array(Changed).check(
        Schema.isMinLength(casesPerRun),
        Schema.isMaxLength(casesPerRun)
      ),
    ],
    ([changed]) =>
      Effect.forEach(changed, changes, { concurrency: casesPerRun }).pipe(
        Effect.map((held) => held.every(Boolean)),
        Effect.provide(hostWithCommands)
      ),
    { arbitrary: { runs: 5 } }
  );

  it.live.prop(
    "lists every entry of a folder once, a folder as dir and a file or link as file",
    [
      Schema.Array(Listing).check(
        Schema.isMinLength(casesPerRun),
        Schema.isMaxLength(casesPerRun)
      ),
    ],
    ([listings]) =>
      Effect.forEach(listings, lists, { concurrency: casesPerRun }).pipe(
        Effect.map((held) => held.every(Boolean)),
        Effect.provide(hostWithCommands)
      ),
    { arbitrary: { runs: 5 } }
  );

  it.live.prop(
    "writes the given bytes into a folder that exists or that it makes",
    [
      Schema.Array(Written).check(
        Schema.isMinLength(casesPerRun),
        Schema.isMaxLength(casesPerRun)
      ),
    ],
    ([written]) =>
      Effect.forEach(written, writes, { concurrency: casesPerRun }).pipe(
        Effect.map((held) => held.every(Boolean)),
        Effect.provide(hostWithCommands)
      ),
    { arbitrary: { runs: 5 } }
  );

  it.live.prop(
    "reads the same text that it wrote, with a byte order mark anywhere in it",
    [
      Schema.Array(Text).check(
        Schema.isMinLength(casesPerRun),
        Schema.isMaxLength(casesPerRun)
      ),
    ],
    ([texts]) =>
      Effect.forEach(texts, readsBack, { concurrency: casesPerRun }).pipe(
        Effect.map((held) => held.every(Boolean))
      ),
    { arbitrary: { runs: 5 } }
  );
});

describe.skipIf(!isSupported)("fs.write of a sandbox", () => {
  it.live.each([
    { dir: "<root>/link", named: "<root>/link" },
    { dir: "<root>//link", named: "<root>//link" },
    { dir: "<root>/project/../link", named: "<root>/link" },
    { dir: "~/../../../..<root>/link", named: "~/../../../..<root>/link" },
    ...(isLinux
      ? []
      : [
          {
            dir: "/System/Volumes/Data<root>/project",
            named: "/System/Volumes/Data<root>/project",
          },
        ]),
  ])(
    "writes to the file in dir $dir that a path names below $named",
    Effect.fnUntraced(
      function* writesBelowDir({ dir, named }) {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());

        yield* fs.makeDirectory(`${root}/project`);

        yield* fs.symlink(`${root}/project`, `${root}/link`);

        yield* Effect.promise(async () => {
          const spelled = await nativeSandbox({
            dir: dir.replace("<root>", root),
          }).create({});

          try {
            await spelled.fs.write(
              `${named.replace("<root>", root)}/file`,
              "x"
            );
          } finally {
            await spelled.destroy();
          }
        });

        expect(yield* fs.readDirectory(`${root}/project`)).toStrictEqual([
          "file",
        ]);
      },
      Effect.scoped,
      Effect.provide(hostWithCommands)
    )
  );
});
