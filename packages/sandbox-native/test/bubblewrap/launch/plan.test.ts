import * as NodePath from "@effect/platform-node-shared/NodePath";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as UserDirectories from "effect/persistence/UserDirectories";
import * as Predicate from "effect/Predicate";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import { hold } from "../../../src/bubblewrap/placeholders.ts";
import type { PlanInput } from "../../../src/bubblewrap/plan/input.ts";
import { PlaceOf } from "../../../src/bubblewrap/plan/places.ts";
import { placeholdersOf, placesOf } from "../../../src/bubblewrap/plan/plan.ts";
import { layer as platformLayer } from "../../../src/bubblewrap/platform.ts";
import { isIn } from "../../../src/bubblewrap/walk.ts";
import { Networks } from "../../../src/platform/network.ts";
import { Platform } from "../../../src/platform/platform.ts";
import { RulesRefused } from "../../../src/platform/rules.ts";
import { systemFailure } from "../../../src/platform/systemFailure.ts";
import { folderInfo, onHost } from "../../sandbox.test-utils.ts";
import {
  forgedRow,
  HostTree,
  hostWith,
  withEmptyTables,
} from "./sockets.test-utils.ts";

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
  readonly otherSandboxes?: readonly string[];
  readonly outside?: readonly string[];
  readonly paths?: readonly string[];
  readonly patterns?: readonly string[];
  readonly unreadable?: readonly string[];
  readonly waypoints?: readonly string[];
}

const planIn = Effect.fnUntraced(function* planWorkspace(
  root: string,
  {
    allowWrite = [],
    everything = false,
    otherSandboxes = [],
    outside = [],
    paths = [],
    patterns = [],
    unreadable = [],
    waypoints = [],
  }: Denied
) {
  const under = (names: readonly string[]) =>
    names.map((name) => `${root}/${name}`);

  return yield* placesOf({
    allowWrite: under(allowWrite),
    hostPath: "/usr/bin",
    otherSandboxes: under(otherSandboxes).map((at) => ({
      record: `${at}.json`,
      root: at,
    })),
    readable: [],
    sockets: [],
    unreadable: under(unreadable),
    waypoints: waypoints.map((name) => ({
      at: `${root}/${name}`,
      written: `/as/written/${name}`,
    })),
    writable: [root],
    writeDenied: {
      except: [],
      paths: [...under(paths), ...outside],
      roots: [root],
      patterns,
    },
    everything,
  }).pipe(withEmptyTables);
});

const tagsIn = (
  root: string,
  places: Effect.Success<ReturnType<typeof planIn>>
) =>
  Record.fromEntries(
    places.map(([at, { _tag }]) => [
      isIn(root, at) ? at.slice(root.length + 1) : at,
      _tag,
    ])
  );

const linkRefusal = (target: string, link: string) =>
  `${JSON.stringify(target)} leads through the symbolic link ${JSON.stringify(link)}`;

const socketPlan: PlanInput = {
  allowWrite: [],
  everything: true,
  hostPath: "",
  otherSandboxes: [],
  readable: [],
  sockets: [],
  unreadable: [],
  waypoints: [],
  writable: ["/work"],
  writeDenied: { except: [], paths: [], patterns: [], roots: [] },
};

const hiddenBy = (
  input: Partial<PlanInput>,
  layer: ReturnType<typeof hostWith>["layer"]
) =>
  placesOf({ ...socketPlan, ...input }).pipe(
    Effect.map((places) =>
      places
        .filter(([, place]) => Predicate.isTagged(place, "Hidden"))
        .map(([at]) => at)
    ),
    Effect.provide([layer, NodePath.layer])
  );

const withoutTable = (table: string) =>
  FileSystem.layerNoop({
    lstat: () => Effect.succeed(folderInfo),
    readFileString: (path) =>
      path === table
        ? Effect.fail(
            systemFailure("PermissionDenied", {
              method: "readFileString",
              module: "FileSystem",
            })
          )
        : Effect.succeed(""),
  });

const cannotStart = systemFailure("NotFound", {
  description: "bubblewrap is not started here",
  method: "spawn",
  module: "ChildProcess",
});

const prepareOn = (
  disk: Layer.Layer<FileSystem.FileSystem>,
  paths: readonly string[] = []
) =>
  Platform.use(({ prepare }) =>
    prepare({
      allowWrite: [],
      keychain: false,
      network: Networks.Offline(),
      pinned: [],
      sockets: [],
      trustd: false,
      unreadable: [],
      waypoints: [],
      writable: [],
      writeDenied: { paths, except: [], patterns: [], roots: [] },
    })
  ).pipe(
    Effect.provide(
      platformLayer.pipe(
        Layer.provide(UserDirectories.layer),
        Layer.provide(
          Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() => Effect.fail(cannotStart))
          )
        ),
        Layer.provide([disk, NodePath.layer])
      )
    ),
    Effect.flip
  );

const neverBelow = <A>(path: string, answer: A) =>
  path.startsWith("/hangs") ? Effect.never : Effect.succeed(answer);

const namesSocket = (message: string, at: string) =>
  at
    .split(forgedRow)
    .map((_, cut, parts) => parts.slice(0, cut + 1).join(forgedRow))
    .some((named) => message.includes(JSON.stringify(named)));

describe("the places of a command", () => {
  it.live.each<{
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
      denied: { waypoints: ["hooks"] },
      name: "binds a folder that the path of a rule enters and leaves again",
      places: { "": "Write", hooks: "Write" },
    },
    {
      denied: { waypoints: ["hooks/gone"] },
      name: "binds the existing folders above a missing folder that the path of a rule enters and leaves again",
      places: { "": "Write", hooks: "Write" },
    },
    {
      denied: { allowWrite: ["src", "gone"], everything: true },
      name: "leaves out an allowWrite entry that does not exist",
      places: {
        "": "Write",
        "/run": "Private",
        "/tmp": "Private",
        src: "Write",
      },
    },
    {
      denied: {
        allowWrite: [".github", "secret"],
        otherSandboxes: [".github/workflows", "src"],
      },
      name: "covers another sandbox below dir and below one of the allowWrite entries",
      places: {
        "": "Write",
        ".github": "Write",
        ".github/workflows": "Other",
        secret: "Write",
        src: "Other",
      },
    },
  ])(
    "$name",
    Effect.fnUntraced(function* test({ denied, places }) {
      const planned = yield* onHost(
        Effect.gen(function* plan() {
          const root = yield* workspace;

          return tagsIn(root, yield* planIn(root, denied));
        }).pipe(Effect.scoped)
      );

      expect(planned).toStrictEqual(places);
    })
  );

  it.live.each<{
    readonly denied: Denied;
    readonly link: string;
    readonly name: string;
    readonly target: (root: string) => string;
    readonly to: string;
  }>([
    {
      denied: { patterns: ["link/app.ts"] },
      link: "link",
      name: "a denied path that leads through a link in a writable folder",
      target: (root) => `${root}/link/app.ts`,
      to: "src",
    },
    {
      denied: { waypoints: ["link"] },
      link: "link",
      name: "a dir or allowWrite entry that leads through a link in a writable folder",
      target: () => "/as/written/link",
      to: "src",
    },
    {
      denied: { unreadable: ["link"] },
      link: "link",
      name: "a secret that is a link in a writable folder",
      target: (root) => `${root}/link`,
      to: "gone",
    },
  ])(
    "refuses $name, and names both",
    Effect.fnUntraced(function* refuses({ denied, link, target, to }) {
      const { refused, why } = yield* onHost(
        Effect.gen(function* plan() {
          const fs = yield* FileSystem.FileSystem;
          const root = yield* workspace;

          yield* fs.symlink(`${root}/${to}`, `${root}/${link}`);

          return {
            refused: yield* Effect.flip(planIn(root, denied)),
            why: linkRefusal(target(root), `${root}/${link}`),
          };
        }).pipe(Effect.scoped)
      );

      expect(refused).toBeInstanceOf(RulesRefused);

      expect(refused.message).toContain(why);
    })
  );

  it.live(
    "refuses a writable folder that was replaced with a link",
    Effect.fnUntraced(function* refusesAWritableFolder() {
      const { moved, refused } = yield* onHost(
        Effect.gen(function* plan() {
          const fs = yield* FileSystem.FileSystem;
          const root = yield* workspace;

          const link = `${root}/moved`;

          yield* fs.symlink(`${root}/src`, link);

          return {
            moved: JSON.stringify(link),
            refused: yield* Effect.flip(
              planIn(root, { allowWrite: ["moved"] })
            ),
          };
        }).pipe(Effect.scoped)
      );

      expect(refused).toBeInstanceOf(RulesRefused);

      expect(refused.message).toContain(`bubblewrap: ${moved} no longer leads`);
    })
  );

  it.live(
    "leaves a link in the folder of a * pattern to that folder, and seals only the missing path in an empty folder",
    Effect.fnUntraced(function* leavesALinkIn() {
      const planned = yield* onHost(
        Effect.gen(function* plan() {
          const fs = yield* FileSystem.FileSystem;
          const root = yield* workspace;

          yield* fs.symlink("pre-commit", `${root}/hooks/link`);

          yield* fs.makeDirectory(`${root}/empty`);

          return tagsIn(
            root,
            yield* planIn(root, {
              patterns: ["hooks/*.sh", "empty/deploy/key"],
            })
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
    })
  );

  it.live(
    "follows a link outside the writable folders and refuses a loop of links",
    Effect.fnUntraced(function* followsALinkOutside() {
      const { loop, through, why } = yield* onHost(
        Effect.gen(function* plan() {
          const fs = yield* FileSystem.FileSystem;
          const root = yield* workspace;

          const outside = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped()
          );

          yield* fs.symlink(root, `${outside}/to`);

          yield* fs.symlink("loop", `${outside}/loop`);

          const denying = (path: string) => planIn(root, { outside: [path] });

          return {
            loop: yield* Effect.flip(denying(`${outside}/loop/x`)),
            through: tagsIn(root, yield* denying(`${outside}/to/src/app.ts`)),
            why: linkRefusal(`${outside}/loop/x`, `${outside}/loop`),
          };
        }).pipe(Effect.scoped)
      );

      expect(loop).toBeInstanceOf(RulesRefused);

      expect(loop.message).toContain(why);

      expect(through).toStrictEqual({
        "": "Write",
        src: "Write",
        "src/app.ts": "Read",
      });
    })
  );

  it.live(
    "keeps the placeholder of another command, the user's empty folders and the user's file",
    Effect.fnUntraced(function* keepsThePlaceholderOf() {
      const seen = yield* onHost(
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
    })
  );

  it.live(
    "hides a socket alone when its folder, which the user may not list, also holds dir",
    Effect.fnUntraced(function* hidesASocketAlone() {
      const closed = {
        digits: { group: 1, others: 1, owner: 3 },
        isMine: false,
        isOfMyGroup: false,
      };

      const { layer } = hostWith([
        {
          allowed: Option.none(),
          folders: [
            { name: [], rights: closed },
            { name: [], rights: { ...closed, isMine: true } },
          ],
          isInWritable: false,
          onPath: Option.none(),
          sockets: [
            {
              depth: 1,
              name: [],
              now: "Socket",
              rights: { ...closed, digits: { group: 7, others: 7, owner: 7 } },
            },
          ],
        },
      ]);

      expect(
        yield* hiddenBy({ allowWrite: ["/srv/0/0/1"] }, layer)
      ).toStrictEqual(["/srv/0/0/s0"]);
    })
  );

  it.live.each(["/proc/net/unix", "/proc/self/mountinfo"])(
    "refuses when the host does not show %s, which tells what to hide",
    Effect.fnUntraced(function* refusesWhenTheHost(table: string) {
      const refused = yield* hiddenBy({}, withoutTable(table)).pipe(
        Effect.flip
      );

      expect(refused).toBeInstanceOf(RulesRefused);

      expect(refused.message).toContain(table);
    })
  );

  it.live(
    "names the record of a sandbox whose folder cannot be looked at, as on a dead mount",
    Effect.fnUntraced(function* namesTheRecordOf() {
      const sandbox = { record: "/state/a.json", root: "/dead/a" };

      const refused = yield* hiddenBy(
        { otherSandboxes: [sandbox] },
        FileSystem.layerNoop({
          exists: () =>
            Effect.fail(
              systemFailure("Unknown", {
                method: "access",
                module: "FileSystem",
              })
            ),
          lstat: () => Effect.succeed(folderInfo),
          readFileString: () => Effect.succeed(""),
        })
      ).pipe(Effect.flip);

      expect(refused).toBeInstanceOf(RulesRefused);

      expect(refused.message).toContain(sandbox.root);

      expect(refused.message).toContain(
        `Remove the record "${sandbox.record}"`
      );
    })
  );

  it.effect(
    "names the record of a sandbox whose folder gives no answer, as on a network drive that hangs",
    Effect.fnUntraced(function* namesHangingSandbox() {
      const sandbox = { record: "/state/a.json", root: "/hangs/a" };

      const planning = yield* Effect.forkChild(
        hiddenBy(
          { otherSandboxes: [sandbox] },
          FileSystem.layerNoop({
            exists: (path) => neverBelow(path, true),
            lstat: (path) => neverBelow(path, folderInfo),
            readFileString: () => Effect.succeed(""),
          })
        ).pipe(Effect.flip)
      );

      yield* TestClock.adjust("10 seconds");

      const refused = yield* Fiber.join(planning);

      expect(refused).toBeInstanceOf(RulesRefused);

      expect(refused.message).toContain(sandbox.root);

      expect(refused.message).toContain(
        `the folder of the sandbox "${sandbox.root}" gave no answer`
      );

      expect(refused.message).toContain(
        `Remove the record "${sandbox.record}" only when`
      );
    })
  );

  it.effect(
    "looks at no sandbox on a drive below /run that hangs, because commands do not see it",
    Effect.fnUntraced(function* skipsUnseenDrive() {
      const planning = yield* Effect.forkChild(
        hiddenBy(
          {
            otherSandboxes: [{ record: "/state/a.json", root: "/run/hangs/a" }],
          },
          FileSystem.layerNoop({
            exists: () => Effect.never,
            lstat: (path) =>
              path.startsWith("/run/hangs")
                ? Effect.never
                : Effect.succeed(folderInfo),
            readFileString: (path) =>
              Effect.succeed(
                path === "/proc/self/mountinfo"
                  ? "1 0 0:1 / / rw - ext4 /dev/disk rw\n2 1 0:2 / /run/hangs rw - fuse drive rw\n"
                  : ""
              ),
          })
        )
      );

      yield* TestClock.adjust("10 seconds");

      expect(yield* Fiber.join(planning)).toStrictEqual([]);
    })
  );

  it.effect(
    "hides a sandbox on a drive of its own that commands see",
    Effect.fnUntraced(function* hidesOnSeenDrive() {
      const root = "/mnt/usb/boxes/a";

      const places = yield* placesOf({
        ...socketPlan,
        otherSandboxes: [{ record: "/state/a.json", root }],
      }).pipe(
        Effect.provide([
          FileSystem.layerNoop({
            access: () => Effect.void,
            exists: () => Effect.succeed(true),
            lstat: () => Effect.succeed(folderInfo),
            readFileString: (path) =>
              Effect.succeed(
                path === "/proc/self/mountinfo"
                  ? "1 0 0:1 / / rw - ext4 /dev/disk rw\n2 1 0:2 / /mnt/usb rw - ext4 /dev/usb rw\n"
                  : ""
              ),
          }),
          NodePath.layer,
        ])
      );

      expect(places).toContainEqual([
        root,
        PlaceOf.Other({ inWritable: false }),
      ]);
    })
  );

  it.effect(
    "hides a sandbox where commands see it, when its record names a link below /run",
    Effect.fnUntraced(function* hidesBehindUnseenLink() {
      const places = yield* placesOf({
        ...socketPlan,
        otherSandboxes: [{ record: "/state/a.json", root: "/run/boxes/a" }],
      }).pipe(
        Effect.provide([
          FileSystem.layerNoop({
            access: () => Effect.void,
            exists: () => Effect.succeed(true),
            lstat: (path) =>
              Effect.succeed(
                path === "/run/boxes"
                  ? { ...folderInfo, type: "SymbolicLink" }
                  : folderInfo
              ),
            readFileString: () => Effect.succeed(""),
            readLink: () => Effect.succeed("/srv/moved"),
          }),
          NodePath.layer,
        ])
      );

      expect(places).toContainEqual([
        "/srv/moved/a",
        PlaceOf.Other({ inWritable: false }),
      ]);
    })
  );

  it.effect(
    "looks once for a sandbox whose folder gives no answer, because every look keeps a thread of the process",
    Effect.fnUntraced(function* looksOnce() {
      const looks = yield* Ref.make(0);

      const disk = FileSystem.layerNoop({
        exists: () =>
          Effect.andThen(
            Ref.update(looks, (count) => count + 1),
            Effect.never
          ),
        lstat: () => Effect.succeed(folderInfo),
        makeDirectory: () => Effect.void,
        readDirectory: () => Effect.succeed(["a.json"]),
        readFileString: (path) =>
          Effect.succeed(path.endsWith("a.json") ? `{"root":"/hangs/a"}` : ""),
      });

      const preparing = yield* Effect.forkChild(prepareOn(disk));

      yield* TestClock.adjust("10 minutes");

      expect((yield* Fiber.join(preparing)).message).toContain("/hangs/a");

      expect(yield* Ref.get(looks)).toBe(1);
    })
  );

  it.effect(
    "tries again after a folder above a denied path was closed for a moment",
    Effect.fnUntraced(function* triesAgain() {
      const looks = yield* Ref.make(0);

      const refused = yield* prepareOn(
        FileSystem.layerNoop({
          lstat: (path) =>
            path === "/dir/key"
              ? Ref.getAndUpdate(looks, (count) => count + 1).pipe(
                  Effect.filterOrFail(
                    (count) => count > 0,
                    () =>
                      systemFailure("PermissionDenied", {
                        method: "lstat",
                        module: "FileSystem",
                      })
                  ),
                  Effect.as(folderInfo)
                )
              : Effect.succeed(folderInfo),
          makeDirectory: () => Effect.void,
          readDirectory: () => Effect.succeed([]),
          readFileString: () => Effect.succeed(""),
        }),
        ["/dir/key"]
      );

      expect(refused.message).toContain("bubblewrap is not started here");
    })
  );

  it.live.prop(
    "hides every socket that a command could connect to and as little else as bubblewrap can, and refuses when that would hide a folder of the user, for every tree of folders",
    [Schema.Array(HostTree).check(Schema.isMaxLength(3))],
    ([trees]) => {
      const { allowWrite, canMount, layer, onPath, sockets } = hostWith(trees);

      const suspects = sockets.filter(({ mayBeReached }) => mayBeReached);

      const holdsFolderOfUser = (place: string) =>
        [...allowWrite, ...onPath].some((folder) => isIn(place, folder));

      return hiddenBy({ allowWrite, hostPath: onPath.join(":") }, layer).pipe(
        Effect.match({
          onFailure: ({ message }) =>
            suspects.some(
              ({ at, places }) =>
                namesSocket(message, at) && places.every(holdsFolderOfUser)
            ),
          onSuccess: (hidden) =>
            sockets.every(
              ({ at, isReached }) =>
                !isReached || hidden.some((place) => isIn(place, at))
            ) &&
            hidden.every(
              (place) =>
                canMount(place) &&
                !holdsFolderOfUser(place) &&
                suspects.some(({ places }) => places.at(-1) === place)
            ),
        })
      );
    },
    { arbitrary: { runs: 1000 } }
  );
});
