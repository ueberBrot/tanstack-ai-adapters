import * as NodePath from "@effect/platform-node-shared/NodePath";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import { hold } from "../../src/bubblewrap/placeholders.ts";
import { placeholdersOf, placesOf } from "../../src/bubblewrap/plan.ts";
import { isIn } from "../../src/bubblewrap/walk.ts";
import { onHost } from "../sandbox.test-utils.ts";
import { HostSocket, kernelWith, placed } from "./sockets.test-utils.ts";

const files = [
  ".env",
  ".github/workflows/ci.yml",
  ".github/workflows/notes.md",
  "hooks/pre-commit",
  "secret/key",
  "src/app.ts",
];

const workspace = Effect.gen(function* makeWorkspace() {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());

  for (const file of files) {
    const folder = `${root}/${file}`.replace(/\/[^/]+$/u, "");

    yield* fs.makeDirectory(folder, { recursive: true });

    yield* fs.writeFileString(`${root}/${file}`, "before");
  }

  return root;
});

interface Denied {
  readonly allowWrite?: readonly string[];
  readonly everything?: boolean;
  readonly linkFree?: readonly string[];
  readonly otherSandboxes?: readonly string[];
  readonly outside?: readonly string[];
  readonly paths?: readonly string[];
  readonly patterns?: readonly string[];
  readonly unreadable?: readonly string[];
}

const planIn = Effect.fnUntraced(function* planWorkspace(
  root: string,
  {
    allowWrite = [],
    everything = false,
    linkFree = [],
    otherSandboxes = [],
    outside = [],
    paths = [],
    patterns = [],
    unreadable = [],
  }: Denied
) {
  const under = (names: readonly string[]) =>
    names.map((name) => `${root}/${name}`);

  return yield* placesOf({
    allowWrite: under(allowWrite),
    hostPath: "/usr/bin",
    linkFree: under(linkFree),
    otherSandboxes: under(otherSandboxes),
    readable: [],
    sockets: [],
    unreadable: under(unreadable),
    writable: [root],
    writeDenied: {
      except: [],
      paths: [...under(paths), ...outside],
      roots: [root],
      patterns,
    },
    everything,
  });
});

const tagsIn = (
  root: string,
  places: Effect.Success<ReturnType<typeof planIn>>
) =>
  Record.fromEntries(
    places
      .filter(([at]) => at.startsWith(root))
      .map(([at, { _tag }]) => [at.slice(root.length + 1), _tag])
  );

const hiddenWith = (kernel: ReturnType<typeof kernelWith>, dir: string) =>
  placesOf({
    allowWrite: [],
    everything: true,
    hostPath: "",
    linkFree: [],
    otherSandboxes: [],
    readable: [],
    sockets: [],
    unreadable: [],
    writable: [dir],
    writeDenied: { except: [], paths: [], patterns: [], roots: [] },
  }).pipe(
    Effect.map((places) =>
      places.filter(([, { _tag }]) => _tag === "Hidden").map(([at]) => at)
    ),
    Effect.provide([kernel.layer, NodePath.layer])
  );

describe("the places of a command", () => {
  it.each<{
    readonly denied: Denied;
    readonly name: string;
    readonly places: Record<string, string>;
  }>([
    {
      denied: { paths: [".env"] },
      name: "keeps a denied file read-only",
      places: { "": "Write", ".env": "Read" },
    },
    {
      denied: { patterns: [".github/workflows"] },
      name: "binds the folder above a denied folder, so that no command renames it",
      places: {
        "": "Write",
        ".github": "Write",
        ".github/workflows": "Read",
      },
    },
    {
      denied: { patterns: [".github/workflows/*.yml"] },
      name: "keeps the folder of a * pattern read-only and its other children writable",
      places: {
        "": "Write",
        ".github": "Write",
        ".github/workflows": "Read",
        ".github/workflows/ci.yml": "Read",
        ".github/workflows/notes.md": "Write",
      },
    },
    {
      denied: { patterns: [".github", ".github/workflows/*.yml"] },
      name: "keeps a denied folder read-only under a later * pattern",
      places: { "": "Write", ".github": "Read" },
    },
    {
      denied: {
        patterns: [".github/workflows/notes.md", ".github/workflows/*.yml"],
      },
      name: "keeps a denied file read-only in the folder of a later * pattern that does not match it",
      places: {
        "": "Write",
        ".github": "Write",
        ".github/workflows": "Read",
        ".github/workflows/ci.yml": "Read",
        ".github/workflows/notes.md": "Read",
      },
    },
    {
      denied: { patterns: [".github/workflows/*.yml", ".github"] },
      name: "closes what a * pattern opened when a later entry denies the folder above",
      places: {
        "": "Write",
        ".github": "Read",
        ".github/workflows": "Read",
        ".github/workflows/ci.yml": "Read",
        ".github/workflows/notes.md": "Read",
      },
    },
    {
      denied: { patterns: ["deploy/prod/key"] },
      name: "puts a placeholder at the first missing folder",
      places: { "": "Write", deploy: "Absent" },
    },
    {
      denied: { patterns: ["deploy/*.yml"] },
      name: "puts a placeholder at the missing folder of a * pattern",
      places: { "": "Write", deploy: "Absent" },
    },
    {
      denied: { patterns: [".env/inside"] },
      name: "keeps a file read-only that stands where a denied path needs a folder",
      places: { "": "Write", ".env": "Read" },
    },
    {
      denied: { unreadable: ["secret", "src/app.ts"] },
      name: "hides secrets and leaves out what a hidden folder covers",
      places: {
        "": "Write",
        secret: "Hidden",
        src: "Write",
        "src/app.ts": "Hidden",
      },
    },
    {
      denied: { patterns: ["secret/*"], unreadable: ["secret"] },
      name: "hides a secret folder that a * pattern opened before",
      places: { "": "Write", secret: "Hidden" },
    },
    {
      denied: { linkFree: ["hooks/pre-commit"] },
      name: "binds the folders above a path that must not become a link",
      places: { "": "Write", hooks: "Write" },
    },
    {
      denied: { linkFree: ["hooks/gone/dir"] },
      name: "binds the existing folders above a missing path that must not become a link",
      places: { "": "Write", hooks: "Write" },
    },
    {
      denied: { allowWrite: ["src", "gone"], everything: true },
      name: "leaves out an allowWrite entry that does not exist",
      places: { "": "Write", src: "Write" },
    },
    {
      denied: {
        allowWrite: [".github", "secret"],
        otherSandboxes: [".github/workflows", "src"],
      },
      name: "covers another sandbox below one of the allowWrite entries",
      places: {
        "": "Write",
        ".github": "Write",
        ".github/workflows": "Other",
        secret: "Write",
      },
    },
  ])("$name", async ({ denied, places }) => {
    const planned = await onHost(
      Effect.gen(function* plan() {
        const root = yield* workspace;

        return tagsIn(root, yield* planIn(root, denied));
      }).pipe(Effect.scoped)
    );

    expect(planned).toStrictEqual(places);
  });

  it.each<{
    readonly denied: Denied;
    readonly link: string;
    readonly name: string;
    readonly to: string;
  }>([
    {
      denied: { patterns: ["link/app.ts"] },
      link: "link",
      name: "a denied path that leads through a link in a writable folder",
      to: "src",
    },
    {
      denied: { linkFree: ["link/app.ts"] },
      link: "link",
      name: "a dir or allowWrite entry that leads through a link in a writable folder",
      to: "src",
    },
    {
      denied: { unreadable: ["link"] },
      link: "link",
      name: "a secret that is a link in a writable folder",
      to: "gone",
    },
  ])("refuses $name", async ({ denied, link, to }) => {
    const refused = await onHost(
      Effect.gen(function* plan() {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* workspace;

        yield* fs.symlink(`${root}/${to}`, `${root}/${link}`);

        return (yield* Effect.flip(planIn(root, denied))).message;
      }).pipe(Effect.scoped)
    );

    expect(refused).toContain("leads through the symbolic link");
  });

  it("refuses a writable folder that was replaced with a link", async () => {
    const refused = await onHost(
      Effect.gen(function* plan() {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* workspace;

        yield* fs.symlink(`${root}/src`, `${root}/moved`);

        return (yield* Effect.flip(planIn(root, { allowWrite: ["moved"] })))
          .message;
      }).pipe(Effect.scoped)
    );

    expect(refused).toContain("no longer leads");
  });

  it("leaves a link in the folder of a * pattern to that folder, and seals only the missing path in an empty folder", async () => {
    const planned = await onHost(
      Effect.gen(function* plan() {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* workspace;

        yield* fs.symlink("pre-commit", `${root}/hooks/link`);

        yield* fs.makeDirectory(`${root}/empty`);

        return tagsIn(
          root,
          yield* planIn(root, { patterns: ["hooks/*.sh", "empty/deploy/key"] })
        );
      }).pipe(Effect.scoped)
    );

    expect(planned).toStrictEqual({
      "": "Write",
      empty: "Write",
      "empty/deploy": "Absent",
      hooks: "Read",
      "hooks/pre-commit": "Write",
    });
  });

  it("follows a link outside the writable folders and refuses a loop of links", async () => {
    const { loop, through } = await onHost(
      Effect.gen(function* plan() {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* workspace;
        const outside = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());

        yield* fs.symlink(root, `${outside}/to`);

        yield* fs.symlink("loop", `${outside}/loop`);

        const denying = (path: string) => planIn(root, { outside: [path] });

        return {
          loop: (yield* Effect.flip(denying(`${outside}/loop/x`))).message,
          through: tagsIn(root, yield* denying(`${outside}/to/src/app.ts`)),
        };
      }).pipe(Effect.scoped)
    );

    expect(loop).toContain("leads through the symbolic link");

    expect(through).toStrictEqual({
      "": "Write",
      src: "Write",
      "src/app.ts": "Read",
    });
  });

  it("keeps the placeholder of another command, the user's empty folders and the user's file", async () => {
    const seen = await onHost(
      Effect.gen(function* holdTwice() {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* workspace;

        yield* fs.makeDirectory(`${root}/empty`);

        const holdAll = planIn(root, {
          patterns: ["deploy/prod", "empty"],
        }).pipe(
          Effect.tap((places) =>
            Effect.forEach(placeholdersOf(places), hold, { discard: true })
          )
        );

        const afterSecond = yield* Effect.scoped(
          holdAll.pipe(
            Effect.andThen(Effect.scoped(holdAll)),
            Effect.map((places) => tagsIn(root, places)),
            Effect.zip(fs.exists(`${root}/deploy`))
          )
        );

        const afterFirst = yield* fs.exists(`${root}/deploy`);

        const first = yield* Scope.make();

        yield* holdAll.pipe(Scope.provide(first));

        yield* Effect.scoped(
          holdAll.pipe(Effect.andThen(Scope.close(first, Exit.void)))
        );

        yield* Effect.scoped(
          holdAll.pipe(
            Effect.andThen(fs.remove(`${root}/deploy`, { recursive: true })),
            Effect.andThen(fs.writeFileString(`${root}/deploy`, "mine"))
          )
        );

        yield* Effect.scoped(
          planIn(root, { patterns: ["made/prod"] }).pipe(
            Effect.tap((places) =>
              Effect.forEach(placeholdersOf(places), hold, { discard: true })
            ),
            Effect.andThen(fs.remove(`${root}/made`, { recursive: true })),
            Effect.andThen(fs.makeDirectory(`${root}/made`))
          )
        );

        return {
          afterFirst,
          afterSecond,
          made: yield* fs.exists(`${root}/made`),
          empty: yield* fs.readDirectory(`${root}/empty`),
          file: yield* fs.readFileString(`${root}/deploy`),
        };
      }).pipe(Effect.scoped)
    );

    expect(seen).toStrictEqual({
      afterFirst: false,
      afterSecond: [{ "": "Write", deploy: "Absent", empty: "Absent" }, true],
      empty: [],
      file: "mine",
      made: true,
    });
  });

  it("hides a socket alone when its folder, which nobody may list, also holds dir", async () => {
    const socket = placed(
      {
        folders: [
          {
            digits: { group: 1, others: 1, owner: 3 },
            isMine: false,
            isOfMyGroup: false,
            name: [],
          },
        ],
        isGone: false,
        isInWritable: false,
        name: [],
      },
      0
    );

    await expect(
      Effect.runPromise(hiddenWith(kernelWith([socket]), "/srv/0/0/dir"))
    ).resolves.toStrictEqual(["/srv/0/0/s"]);
  });

  it.effect.prop(
    "hides every socket of a host program that a command could connect to, and plans only mounts that bubblewrap can make, for every name and every folder",
    [Schema.Array(HostSocket).check(Schema.isMaxLength(4))],
    ([given]) => {
      const sockets = given.map(placed);
      const kernel = kernelWith(sockets);

      return hiddenWith(kernel, "/work").pipe(
        Effect.map(
          (hidden) =>
            hidden.every(kernel.canMount) &&
            sockets.every(
              ({ at, isReached }) =>
                !isReached || hidden.some((above) => isIn(above, at))
            )
        )
      );
    }
  );
});
