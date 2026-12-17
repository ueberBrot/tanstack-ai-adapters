import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { isLinux, isSupported, nativeSandbox } from "../platform.test-utils.ts";
import { chainOfLinks, hostWithCommands } from "../sandbox.test-utils.ts";

const Between = Schema.Literals(["/", "//", "/./", "/hop/../"]);

const asWritten = ["area", "via/../area"] as const;

const spellingOf = <const Above extends readonly string[]>(above: Above) =>
  Schema.Struct({
    above: Schema.Literals(above),
    after: Schema.Literals(["", "/", "//", "/."]),
    first: Between,
    second: Between,
  });

const AsSystem = spellingOf(["area", "via/.."]);

const linkInArea = "area/turn/..";

const tooManyLinks = "chain/..";

const Denied = spellingOf([...asWritten, "via/..", linkInArea, tooManyLinks]);

const AsWritten = spellingOf(asWritten);

const PathCase = Schema.Struct({
  allowWrite: AsSystem,
  denyFiles: Denied,
  denyWrite: Denied,
  dir: AsWritten,
  linked: Schema.Boolean,
  workspaceRoot: AsWritten,
});

const clean = {
  above: "area",
  after: "",
  first: "/",
  second: "/",
} satisfies typeof AsWritten.Type;

const cleanCase = {
  allowWrite: clean,
  denyFiles: clean,
  denyWrite: clean,
  dir: clean,
  linked: true,
  workspaceRoot: clean,
} satisfies typeof PathCase.Type;

const casesPerRun = 6;

const parts = 4;

const makeWorld = Effect.fnUntraced(function* world(linked: boolean) {
  const fs = yield* FileSystem.FileSystem;

  const root = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "seatbelt-spelling-" })
  );

  const area = `${root}/area`;
  const real = linked ? `${root}/real` : area;

  yield* Effect.forEach(
    [`${root}/hop`, `${root}/other`, `${area}/hop`, `${real}/project`],
    (folder) => fs.makeDirectory(folder, { recursive: true }),
    { discard: true }
  );

  yield* fs.writeFileString(`${real}/guard`, "keep");

  yield* fs.writeFileString(`${real}/key`, "secret");

  yield* fs.symlink(`${area}/hop`, `${root}/via`);

  yield* fs.symlink(`${real}/project`, `${area}/turn`);

  yield* chainOfLinks(`${real}/project`, `${root}/chain`);

  if (linked) {
    yield* Effect.forEach(
      ["project", "guard", "key"],
      (name) => fs.symlink(`${real}/${name}`, `${area}/${name}`),
      { discard: true }
    );
  }

  return { project: `${real}/project`, root };
});

const script = [
  "{",
  'cd "$AREA"',
  "echo x > free && echo allowWrite",
  "mv project project.old && ln -s ../other project && echo dir",
  "rm guard && echo denyWrite",
  "echo x > guard && echo denyWrite",
  "rm key && echo denyFiles",
  "cat key && echo denyFiles",
  "rm turn && ln -s ../other turn && echo link",
  "} 2>/dev/null",
].join("\n");

const outcomeOf = (input: typeof PathCase.Type) =>
  Effect.scoped(
    Effect.gen(function* runCase() {
      const { linked, workspaceRoot } = input;
      const fs = yield* FileSystem.FileSystem;
      const { project, root } = yield* makeWorld(linked);

      const spell = (
        { above, after, first, second }: typeof Denied.Type,
        name: string
      ) => `${root}${first}${above}${second}${name}${after}`;

      const { above, after, first } = input.allowWrite;

      const provider = nativeSandbox({
        dir: spell(input.dir, "project"),
        filesystem: {
          allowWrite: [`${root}${first}${above}${after}`],
          denyWrite: [spell(input.denyWrite, "guard")],
        },
        secrets: { deny: { files: [spell(input.denyFiles, "key")] } },
      });

      return yield* Effect.tryPromise(async () => {
        const virtualRoot = `${workspaceRoot.first}work${workspaceRoot.after}`;

        const box = await provider.create({
          workspace: { root: virtualRoot, source: { type: "none" } },
        });

        try {
          await box.fs.write("/work/file", "x");

          await box.fs.read(`${virtualRoot}/file`);

          const { stdout } = await box.process.exec(script, {
            env: { AREA: `${root}/area` },
          });

          return stdout;
        } finally {
          await box.destroy();
        }
      }).pipe(
        Effect.map((stdout) => ({ stdout })),
        Effect.catchTag("UnknownError", ({ cause }) =>
          Effect.succeed({
            refused: /through (?:the|more than 32) symbolic link/u.test(
              String(cause)
            ),
          })
        ),
        Effect.zip(fs.exists(`${project}/file`))
      );
    })
  );

const expected = ({ denyFiles, denyWrite, linked }: typeof PathCase.Type) => {
  const denied = new Set([denyFiles.above, denyWrite.above]);
  const turns = denied.has(linkInArea);

  const refused = denied.has(tooManyLinks) || (isLinux && (linked || turns));

  return refused
    ? [{ refused: true }, false]
    : [{ stdout: turns ? "allowWrite\n" : "allowWrite\nlink\n" }, true];
};

describe.skipIf(!isSupported)("a path option", () => {
  it.each([
    { name: "a clean path", spelling: clean },
    { name: "a / at the end", spelling: { ...clean, after: "/" as const } },
    { name: "a . in it", spelling: { ...clean, second: "/./" as const } },
    {
      name: "a .. after a folder",
      spelling: { ...clean, second: "/hop/../" as const },
    },
    {
      name: "a .. after a link",
      spelling: { ...clean, above: "via/../area" as const },
    },
  ])(
    "lets no command point the link that dir names elsewhere when dir is spelled with $name",
    async ({ spelling }) => {
      const input = { ...cleanCase, dir: spelling };

      await expect(
        Effect.runPromise(
          outcomeOf(input).pipe(Effect.provide(hostWithCommands))
        )
      ).resolves.toStrictEqual(expected(input));
    }
  );

  for (const part of Array.from({ length: parts }, (_, index) => index + 1)) {
    it.live.prop(
      `protects the same for every spelling of dir, filesystem.allowWrite, filesystem.denyWrite, secrets.deny.files and workspace.root, part ${part} of ${parts}`,
      [
        Schema.Array(PathCase).check(
          Schema.isMinLength(casesPerRun),
          Schema.isMaxLength(casesPerRun)
        ),
      ],
      ([cases]) =>
        Effect.forEach(
          cases,
          (input) =>
            outcomeOf(input).pipe(
              Effect.map(
                (outcome) =>
                  JSON.stringify(outcome) === JSON.stringify(expected(input))
              )
            ),
          { concurrency: casesPerRun }
        ).pipe(
          Effect.map((held) => held.every(Boolean)),
          Effect.provide(hostWithCommands)
        ),
      { arbitrary: { runs: 1 } }
    );
  }
});
