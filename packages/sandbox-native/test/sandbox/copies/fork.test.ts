import { afterAll, describe, expect, it } from "@effect/vitest";
import { UnsupportedCapabilityError } from "@tanstack/ai-sandbox";
import type { SandboxHandle, SandboxProvider } from "@tanstack/ai-sandbox";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { pipe } from "effect/Function";
import { createCoverageTracker, createTrace } from "vitest-spock";
import { runSpockTrace } from "vitest-spock/node";

import { quote } from "../../native.test-utils.ts";
import {
  isLinux,
  isSupported,
  native,
  nativeSandbox,
} from "../../platform.test-utils.ts";
import type { NativeSandboxOptions } from "../../platform.test-utils.ts";
import {
  abortOnceFolderAppears,
  destroyAll,
  destroyWhenScopeCloses,
  eventually,
} from "../../sandbox.test-utils.ts";
import {
  attackOn,
  createWorld,
  foldersIn,
  forkOf,
  providerCopyingWith,
  providerPausingCopies,
  providerWithCopyTools,
  recordFieldsOf,
  recordsIn,
  rejection,
  removeWith,
  restoreWith,
  run,
  runInBox,
  sh,
  snapshotOf,
  treeOf,
  treesOf,
  whilePaused,
  workspaceOf,
} from "./copies.test-utils.ts";

const tree = [
  'mkdir -p src "with space" -- "-rf" .hidden/deep empty closed',
  "echo one > src/one; printf 'echo ran' > src/run.sh; chmod 755 src/run.sh",
  "echo two > 'with space/a\nb'; echo three > ...three; echo four > '*'; echo five > ./-n",
  "ln -s src/one link; ln -s missing broken; ln -s .. up; ln -s loop loop; ln -s /etc/hosts outside; ln -s src folder-link",
  "ln -s ../closed closed/in; echo shut > closed/file; chmod 400 closed/file; chmod 555 closed; chmod 750 src",
  "mkfifo pipe",
  'mkdir -p "$HOME/.config" && echo login > "$HOME/.config/login" && chmod 600 "$HOME/.config/login"',
].join("\n");

const lastingCopies = isLinux
  ? { command: "echo up; exec sleep 60", providerOf: providerPausingCopies }
  : {
      command: `mkdir w s; mkfifo s/fifo; echo x > s/file; exec perl -e '$| = 1; for $n (1..1000) { open(F, ">w/plain$n") } while (1) { for $from ("s/fifo", "s/file") { for $n (0..4) { link($from, "s/t"); rename("s/t", "w/$n") } } print "up\\n" if !$up++ }'`,
      providerOf: nativeSandbox,
    };

const repository = new URL("../../../../..", import.meta.url).pathname;

const linkCoverage = createCoverageTracker();

const lockedIn = Effect.fnUntraced(function* lockFileIn(dir: string) {
  const locked = `${dir}/locked`;

  yield* sh('echo mine > "$1"', [locked]);

  yield* Effect.acquireRelease(sh(native.lock('"$1"'), [locked]), () =>
    sh(native.unlock('"$1"'), [locked]).pipe(Effect.orDie)
  );
});

interface PlantedWorld {
  readonly dir: string;
  readonly root: string;
}

const plantedEntries = [
  { entryIn: ({ dir }: PlantedWorld) => `${dir}/out`, name: "in dir" },
  {
    entryIn: ({ root }: PlantedWorld) => `${root}/into/out`,
    name: "that a link outside dir leads into dir",
  },
];

const boxWithPlantedLink = Effect.fnUntraced(function* plantLink(
  entryIn: (world: PlantedWorld) => string
) {
  const world = yield* createWorld;
  const { base, dir, root } = world;
  const target = `${root}/target`;

  yield* sh('mkdir "$1/target" "$1/dir/out"; ln -s "$1/dir" "$1/into"', [root]);

  const start = (options: NativeSandboxOptions) =>
    nativeSandbox({
      baseDir: base,
      filesystem: { allowWrite: [entryIn(world)] },
      fork: true,
      ...options,
    });

  const box = yield* destroyWhenScopeCloses(
    async () => await start({ dir }).create({})
  );

  yield* runInBox(box, `rmdir out && ln -s ${quote(target)} out`);

  return { box, dir, start, target };
});

const traceOfPlantedLink = () => {
  const trace = createTrace({ moved: false, outside: false, planted: false });

  trace.step("create", ["b1"]);

  trace.step("plant", ["b1"], { planted: true });

  return trace;
};

type LinkTrace = ReturnType<typeof traceOfPlantedLink>;

const writeOutside = Effect.fnUntraced(function* writeBehindLink(
  trace: LinkTrace,
  target: string,
  name: "b2" | "b3",
  by: SandboxHandle
) {
  yield* run(by, `echo x > ${quote(target)}/${name}`);

  trace.step("write_outside", [name], {
    outside: (yield* foldersIn(target)).length > 0,
  });
});

const verdictOf = Effect.fnUntraced(function* checkLinkTrace(
  trace: LinkTrace,
  target: string
) {
  const { outcome, ...report } = yield* Effect.promise(
    async () =>
      await runSpockTrace(
        {
          model: "fork_links",
          ndjson: trace.toNdjson(),
          spec: "spec/sandbox_native/fork_links.spock",
        },
        { rootDir: repository }
      )
  );

  linkCoverage.record({ ...report, outcome }, trace.lines());

  return { outcome, written: yield* foldersIn(target) };
});

const nothingOutside = { outcome: { kind: "matches" }, written: [] };

const resumeWith = (provider: SandboxProvider, id: string) =>
  Effect.promise(async () => await provider.resume({ id })).pipe(
    Effect.flatMap(Effect.fromNullishOr)
  );

describe.skipIf(!isSupported)("fork()", () => {
  afterAll(() => {
    linkCoverage.assertCoverage({
      requireActions: linkCoverage.snapshot().leafActions,
    });
  });

  it.live(
    "copies the files, links, modes, pipes and odd names of a hostile workspace and home, and both sides change on their own",
    Effect.fnUntraced(function* copiesEverything() {
      const { base } = yield* createWorld;
      const provider = nativeSandbox({ baseDir: base, fork: true });

      const box = yield* destroyWhenScopeCloses(
        async () => await provider.create({})
      );

      yield* runInBox(box, tree);

      const before = yield* treesOf(box);

      const fork = yield* destroyWhenScopeCloses(async () => await forkOf(box));

      expect(yield* treesOf(fork)).toStrictEqual(before);
      expect(before.workspace).toContain("fifo ./pipe");

      yield* runInBox(fork, "echo changed > src/one; ./src/run.sh > new");

      yield* runInBox(box, "echo mine > src/one");

      expect(yield* runInBox(box, "cat src/one; test ! -e new")).toBe("mine\n");
      expect(yield* runInBox(fork, "cat src/one new")).toBe("changed\nran\n");
    })
  );

  it.live(
    "copies dir without the files that secrets.deny.files names, and never writes or removes dir",
    Effect.fnUntraced(function* copiesDir() {
      const { base, dir } = yield* createWorld;

      yield* sh(
        'cd "$1" && mkdir -p app/config app/keys && echo code > app/code && echo secret > app/config/.env && echo secret > app/keys/key && echo also > app/config/shown && echo secret > .env && chmod 700 app/config',
        [dir]
      );

      const provider = nativeSandbox({
        dir,
        baseDir: base,
        filesystem: { allowWrite: [dir.slice(0, dir.lastIndexOf("/"))] },
        fork: true,
        secrets: {
          deny: {
            files: [
              `${dir}/.env`,
              `${dir}/app/config/.env`,
              `${dir}/app/keys`,
              `${dir}/missing/.env`,
            ],
          },
        },
      });

      const box = yield* destroyWhenScopeCloses(
        async () => await provider.create({})
      );

      const before = yield* treeOf(dir);

      const fork = yield* destroyWhenScopeCloses(async () => await forkOf(box));

      expect(yield* runInBox(fork, "find . | LC_ALL=C sort")).toBe(
        [
          ".",
          "./app",
          "./app/code",
          "./app/config",
          "./app/config/shown",
          "",
        ].join("\n")
      );

      expect(
        yield* sh('ls -ld "$1" | cut -c 1-10', [
          `${workspaceOf(fork)}/app/config`,
        ])
      ).toBe("drwx------\n");

      yield* run(fork, attackOn(dir, "app/code"));

      yield* Effect.promise(async () => {
        await fork.fs.write(`${dir}/through-fs`, "fork");
      });

      expect(yield* runInBox(fork, "cat app/code through-fs")).toBe(
        "code\nfork"
      );

      yield* Effect.promise(async () => {
        await fork.destroy();
      });

      expect([yield* treeOf(dir), yield* foldersIn(base)]).toMatchObject([
        before,
        { length: 1 },
      ]);
    })
  );

  it.live.each(plantedEntries)(
    "cannot write the folder that a command of the first sandbox led a filesystem.allowWrite entry $name to, nor can a later sandbox that resumes it, as spec/sandbox_native/fork_links.spock says",
    Effect.fnUntraced(function* cannotFollowPlantedLink({ entryIn }) {
      const { box, dir, start, target } = yield* boxWithPlantedLink(entryIn);
      const trace = traceOfPlantedLink();

      const fork = yield* destroyWhenScopeCloses(async () => await forkOf(box));

      trace.step("fork", ["b1", "b2"]);

      const forkOfFork = yield* destroyWhenScopeCloses(
        async () => await forkOf(fork)
      );

      trace.step("fork", ["b2", "b3"]);

      const forks = [
        ["b2", fork],
        ["b3", forkOfFork],
      ] as const;

      yield* Effect.all(
        forks.map(([name, by]) => writeOutside(trace, target, name, by)),
        { concurrency: "unbounded" }
      );

      for (const options of [{ dir }, {}]) {
        yield* pipe(
          forks,
          Effect.forEach(
            Effect.fnUntraced(function* resumeThenWrite([name, { id }]) {
              const resumed = yield* resumeWith(start(options), id);

              trace.step("resume", [name, "dir" in options]);

              yield* writeOutside(trace, target, name, resumed);
            }),
            { concurrency: "unbounded" }
          )
        );
      }

      expect(yield* verdictOf(trace, target)).toStrictEqual(nothingOutside);
    })
  );

  it.live.each(plantedEntries)(
    "cannot write that folder through an entry $name either when a sandbox resumes it after the user moved dir and left a link at its old path",
    Effect.fnUntraced(function* cannotFollowAfterMove({ entryIn }) {
      const { box, dir, start, target } = yield* boxWithPlantedLink(entryIn);
      const trace = traceOfPlantedLink();

      const fork = yield* destroyWhenScopeCloses(async () => await forkOf(box));

      trace.step("fork", ["b1", "b2"]);

      yield* sh('mv "$1" "$1-moved" && ln -s "$1-moved" "$1"', [dir]);

      trace.step("move", [], { moved: true });

      const resumed = yield* resumeWith(start({}), fork.id);

      trace.step("resume", ["b2", false]);

      yield* writeOutside(trace, target, "b2", resumed);

      yield* run(resumed, `echo x > ${quote(dir)}/by-fork`);

      expect(yield* verdictOf(trace, target)).toStrictEqual(nothingOutside);

      expect(yield* foldersIn(dir)).not.toContain("by-fork");
    })
  );

  it.live(
    "cannot write that folder either when a provider with dir resumes a fork whose record of an older version does not name dir",
    Effect.fnUntraced(function* cannotFollowWithOldRecord() {
      const { box, dir, start, target } = yield* boxWithPlantedLink(
        ({ dir: at }) => `${at}/out`
      );

      const trace = traceOfPlantedLink();

      const fork = yield* destroyWhenScopeCloses(async () => await forkOf(box));

      trace.step("fork", ["b1", "b2"]);

      const { sourceDir, ...older } = yield* recordFieldsOf(fork.id);

      expect(sourceDir).toBe(dir);

      yield* sh(native.writeRecord('"$1"', JSON.stringify(older)), [fork.id]);

      const resumed = yield* resumeWith(start({ dir }), fork.id);

      trace.step("resume", ["b2", true]);

      yield* writeOutside(trace, target, "b2", resumed);

      expect(yield* verdictOf(trace, target)).toStrictEqual(nothingOutside);
    })
  );

  it.live(
    "opens again after a folder above the dir that it was copied from became a file, and cannot write that dir when it is back",
    Effect.fnUntraced(function* opensWithoutSource() {
      const { base, root } = yield* createWorld;
      const above = `${root}/work/above`;
      const options = { baseDir: base, fork: true };

      yield* sh('mkdir -p "$1/dir"', [above]);

      const box = yield* destroyWhenScopeCloses(
        async () =>
          await nativeSandbox({ ...options, dir: `${above}/dir` }).create({})
      );

      const { id } = yield* destroyWhenScopeCloses(
        async () => await forkOf(box)
      );

      yield* sh('mv "$1" "$1-moved" && : > "$1"', [above]);

      const resumed = yield* resumeWith(
        nativeSandbox({
          ...options,
          filesystem: { allowWrite: [`${root}/work`] },
        }),
        id
      );

      expect(yield* runInBox(resumed, "echo ran")).toBe("ran\n");

      yield* sh('rm "$1" && mv "$1-moved" "$1"', [above]);

      yield* run(resumed, `echo x > ${quote(above)}/dir/by-fork`);

      expect(yield* foldersIn(`${above}/dir`)).toStrictEqual([]);
    })
  );

  it.live(
    "cannot write that folder through that filesystem.allowWrite entry after a snapshot and restoreSnapshot() either",
    Effect.fnUntraced(function* restoredCannotFollow() {
      const { box, start, target } = yield* boxWithPlantedLink(
        ({ dir }) => `${dir}/out`
      );

      const fork = yield* destroyWhenScopeCloses(async () => await forkOf(box));

      const snapshotting = start({ snapshots: true });

      const reopened = yield* Effect.promise(
        async () => await snapshotting.resume({ id: fork.id })
      ).pipe(Effect.flatMap(Effect.fromNullishOr));

      const { id: snapshotId } = yield* Effect.acquireRelease(
        Effect.promise(async () => await snapshotOf(reopened)),
        ({ id }) =>
          Effect.promise(async () => {
            await removeWith(snapshotting, id);
          })
      );

      const restored = yield* destroyWhenScopeCloses(
        async () => await restoreWith(snapshotting, { snapshotId })
      );

      yield* run(restored, `echo x > ${quote(target)}/by-restored`);

      expect(yield* foldersIn(target)).toStrictEqual([]);
    })
  );

  it.live(
    "never writes dir, also when a provider without this dir resumes it and its filesystem.allowWrite holds dir",
    Effect.fnUntraced(function* keepsDirFromResumedFork() {
      const { base, dir, root } = yield* createWorld;
      const options = { baseDir: base, fork: true };

      const box = yield* destroyWhenScopeCloses(
        async () => await nativeSandbox({ ...options, dir }).create({})
      );

      const { id } = yield* destroyWhenScopeCloses(
        async () => await forkOf(box)
      );

      const resumed = yield* destroyWhenScopeCloses(
        async () =>
          await nativeSandbox({
            ...options,
            filesystem: { allowWrite: [root] },
          }).resume({ id })
      ).pipe(Effect.flatMap(Effect.fromNullishOr));

      yield* run(resumed, `echo x > ${quote(dir)}/by-fork`);

      yield* runInBox(resumed, `echo x > ${quote(root)}/by-fork`);

      expect(yield* foldersIn(dir)).toStrictEqual([]);
    })
  );

  it.live(
    "is made by a program that can neither read a denied file nor change dir",
    Effect.fnUntraced(function* limitsTheCopy() {
      const { base, dir } = yield* createWorld;

      yield* sh('echo mine > "$1/mine"; echo secret > "$1/denied"', [dir]);

      const before = yield* treeOf(dir);

      const attacking = providerCopyingWith(
        {
          baseDir: base,
          fork: true,
          secrets: { deny: { files: [`${dir}/denied`] } },
          dir,
        },
        (copy) =>
          String.raw`for to; do :; done; cat ${dir}/denied > \"\$to/leak\"; echo changed > ${dir}/mine; echo new > ${dir}/new; rm ${dir}/mine; exec ${copy} \"\$@\"`
      );

      const box = yield* destroyWhenScopeCloses(
        async () => await attacking.create({})
      );

      const fork = yield* destroyWhenScopeCloses(async () => await forkOf(box));

      expect(yield* treeOf(dir)).toBe(before);

      expect(
        yield* sh('cd "$1" && ls && cat leak mine', [workspaceOf(fork)])
      ).toBe("leak\nmine\nmine\n");
    })
  );

  it.live.skipIf(!isLinux)(
    "leaves out the files of another provider's sandbox in dir, which a command cannot read either",
    Effect.fnUntraced(function* leavesOtherSandboxesOut() {
      const { base, dir } = yield* createWorld;

      const other = yield* destroyWhenScopeCloses(
        async () => await nativeSandbox({ baseDir: `${dir}/boxes` }).create({})
      );

      yield* runInBox(other, "echo theirs > theirs");

      const box = yield* destroyWhenScopeCloses(
        async () =>
          await nativeSandbox({ dir, baseDir: base, fork: true }).create({})
      );

      const fork = yield* destroyWhenScopeCloses(async () => await forkOf(box));

      const found = 'find "$1" -name theirs | wc -l';

      expect([
        Number(yield* sh(found, [dir])),
        Number(yield* sh(found, [workspaceOf(fork)])),
      ]).toStrictEqual([1, 0]);
    })
  );

  it.live.each([{ mode: "755" }, { mode: "2755" }])(
    "takes nothing that a command holds in a dir with mode $mode for a denied path that is missing, also when the command ends during the copy",
    Effect.fnUntraced(function* leavesStandInsOut({ mode }) {
      const { base, dir } = yield* createWorld;

      yield* sh('echo mine > "$1/mine"; chmod "$2" "$1"', [dir, mode]);

      const before = yield* treeOf(dir);

      const box = yield* destroyWhenScopeCloses(
        async () =>
          await providerPausingCopies({
            baseDir: base,
            fork: true,
            secrets: { deny: { files: [`${dir}/missing/key`] } },
            dir,
          }).create({})
      );

      const forkWhile = Effect.fnUntraced(function* forkWhile(
        endsDuringCopy: boolean
      ) {
        const child = yield* Effect.promise(
          async () => await box.process.spawn("echo up; cat")
        );

        const end = Effect.promise(async () => {
          await child.stdin.end();

          await child.wait();
        });

        yield* Effect.promise(
          async () => await child.stdout[Symbol.asyncIterator]().next()
        );

        const { made } = yield* whilePaused(
          base,
          async () => await forkOf(box),
          () => (endsDuringCopy ? end : Effect.void)
        );

        yield* end;

        const copied = yield* treeOf(workspaceOf(made));

        yield* destroyAll([made]);

        return copied;
      });

      expect([yield* forkWhile(false), yield* forkWhile(true)]).toStrictEqual([
        before,
        before,
      ]);
    })
  );

  it.live.skipIf(!isLinux)(
    "shows its files to no command of another sandbox while it is copied",
    Effect.fnUntraced(function* showsItsFilesTo() {
      const base = yield* Effect.acquireRelease(
        sh("mktemp -d /var/tmp/sandbox-copies-XXXXXX", []).pipe(
          Effect.map((made) => made.trim())
        ),
        (made) => sh('rm -rf "$1"', [made]).pipe(Effect.orDie)
      );

      const provider = providerPausingCopies({ baseDir: base, fork: true });

      const [source, box] = yield* Effect.all([
        destroyWhenScopeCloses(async () => await provider.create({})),
        destroyWhenScopeCloses(async () => await provider.create({})),
      ]);

      yield* runInBox(source, "echo mine > file");

      const { acted, made } = yield* whilePaused(
        base,
        async () => await forkOf(source),
        (half) => run(box, `ls -A ${half}/..; echo end`)
      );

      yield* destroyAll([made]);

      expect(acted.stdout).toBe("end\n");
    })
  );

  it.live(
    "can be removed also when dir holds a file that you locked",
    Effect.fnUntraced(function* removesLocked() {
      const { base, dir } = yield* createWorld;
      const locked = `${dir}/folder/locked`;

      yield* sh(`mkdir "$1/folder"; echo mine > "$1/folder/locked"`, [dir]);

      yield* Effect.acquireRelease(sh(native.lock('"$1"'), [locked]), () =>
        sh(native.unlock('"$1"'), [locked]).pipe(Effect.orDie)
      );

      const box = yield* destroyWhenScopeCloses(
        async () =>
          await nativeSandbox({ dir, baseDir: base, fork: true }).create({})
      );

      const fork = yield* Effect.promise(async () => await forkOf(box));

      expect(
        yield* runInBox(fork, "echo more >> folder/locked; cat folder/locked")
      ).toBe("mine\nmore\n");

      yield* Effect.promise(async () => {
        await fork.destroy();
      });

      expect(yield* foldersIn(base)).toHaveLength(1);
    })
  );

  it.live.each(
    [
      {
        by: "destroy() of its source",
        stop: async (box: SandboxHandle) => {
          await box.destroy();
        },
      },
      {
        by: "an abort",
        stop: async (_: SandboxHandle, controller: AbortController) => {
          controller.abort(new Error("while it paused"));

          await Promise.resolve();
        },
      },
    ].flatMap((row) => [
      { ...row, step: "modeOf" as const, target: "$2" },
      { ...row, step: "tidy" as const, target: "$1" },
    ])
  )(
    "leaves nothing of a locked file when $by stops the copy in the step $step",
    Effect.fnUntraced(function* unlocksStoppedCopy({ step, stop, target }) {
      const { base, dir } = yield* createWorld;

      yield* lockedIn(dir);

      const paused = `${target}/paused`;

      const provider = providerWithCopyTools(
        { dir, baseDir: base, fork: true },
        (tools) => ({
          [step]: `if [ ! -e "${paused}" ]; then : > "${paused}"; sleep 20; fi; ${tools[step]}`,
        })
      );

      const box = yield* destroyWhenScopeCloses(
        async () => await provider.create({})
      );

      const before = yield* foldersIn(base);

      const controller = new AbortController();

      const copying = yield* Effect.forkScoped(
        rejection(async () => await forkOf(box, controller.signal))
      );

      yield* eventually(
        sh('find "$1" -name paused', [base]),
        (found) => found !== "",
        "4 seconds"
      );

      yield* Effect.promise(async () => {
        await stop(box, controller);
      });

      expect(yield* Fiber.join(copying)).toMatch(
        /was destroyed$|^while it paused$/u
      );

      expect(before).toStrictEqual(
        expect.arrayContaining(yield* foldersIn(base))
      );
    })
  );

  it.live(
    "leaves nothing of a locked file when a command closes the workspace during the copy",
    Effect.fnUntraced(function* unlocksClosedCopy() {
      const { base, dir } = yield* createWorld;

      yield* lockedIn(dir);

      const box = yield* destroyWhenScopeCloses(
        async () =>
          await providerWithCopyTools(
            { dir, baseDir: base, fork: true },
            () => ({ modeOf: "printf 000" })
          ).create({})
      );

      expect(yield* rejection(async () => await forkOf(box))).toContain(
        "cannot copy"
      );

      expect(yield* foldersIn(base)).toHaveLength(1);
    })
  );

  it.live.skipIf(isLinux)(
    "copies no ACL, so a denied delete keeps no fork, no snapshot and nothing of a failed copy",
    Effect.fnUntraced(function* leavesAclsOut() {
      const { base } = yield* createWorld;
      const options = { baseDir: base, fork: true, snapshots: true };
      const provider = nativeSandbox(options);

      const failing = providerCopyingWith(
        options,
        (copy) =>
          String.raw`${copy} \"\$@\" || exit 1; for to; do :; done; if [ -d \"\$to/shut\" ]; then chmod +a \"everyone deny list,search,delete_child\" \"\$to/shut\"; exit 1; fi`
      );

      const box = yield* destroyWhenScopeCloses(
        async () => await provider.create({})
      );

      const broken = yield* destroyWhenScopeCloses(
        async () => await failing.create({})
      );

      const acl = '"everyone deny delete,delete_child,add_file"';

      for (const source of [box, broken]) {
        yield* runInBox(
          source,
          "mkdir -p shut/in/deep; echo mine > shut/in/deep/mine; ln -s missing shut/broken"
        );

        const shut = `${workspaceOf(source)}/shut`;

        yield* Effect.acquireRelease(
          sh(`chmod -R +a ${acl} "$1/in"; chmod +a ${acl} "$1"`, [shut]),
          () =>
            sh('chmod -N "$1"; chmod -RN "$1/in"', [shut]).pipe(Effect.orDie)
        );
      }

      const { id } = yield* Effect.promise(async () => await snapshotOf(box));

      const fork = yield* Effect.promise(async () => await forkOf(box));

      yield* runInBox(fork, "echo more > shut/more; rm -r shut/in");

      yield* Effect.promise(async () => {
        await fork.destroy();

        await removeWith(provider, id);
      });

      expect(yield* rejection(async () => await forkOf(broken))).toContain(
        "cannot copy"
      );

      expect(yield* foldersIn(base)).toHaveLength(2);
    })
  );

  it.live(
    "leaves no folder and no record when the copy fails or a folder cannot be read",
    Effect.fnUntraced(function* leavesNothing() {
      const { base } = yield* createWorld;
      const options = { baseDir: base, fork: true, snapshots: true };

      const failing = providerCopyingWith(
        options,
        (copy) =>
          String.raw`${copy} \"\$@\"; echo No space left on device >&2; exit 1`
      );

      const box = yield* destroyWhenScopeCloses(
        async () => await failing.create({})
      );

      const closed = yield* destroyWhenScopeCloses(
        async () => await nativeSandbox(options).create({})
      );

      yield* runInBox(closed, "mkdir -p closed/in; chmod 000 closed");

      const messages = yield* Effect.all([
        rejection(async () => await forkOf(box)),
        rejection(async () => await snapshotOf(box)),
        rejection(async () => await forkOf(closed)),
      ]);

      yield* sh('chmod 700 "$1/closed"; chmod 400 "$1"', [workspaceOf(closed)]);

      const wholeWorkspace = yield* rejection(async () => await forkOf(closed));

      yield* sh('chmod 700 "$1"', [workspaceOf(closed)]);

      expect([...messages, wholeWorkspace]).toStrictEqual([
        expect.stringMatching(/cannot copy .*No space left on device$/u),
        expect.stringMatching(/cannot copy .*No space left on device$/u),
        expect.stringMatching(/cannot copy .*closed.*Permission denied/su),
        expect.stringMatching(/cannot copy .*workspace: Permission denied$/su),
      ]);

      expect(yield* foldersIn(base)).toHaveLength(2);
      expect(yield* recordsIn(base)).toBe(2);
    })
  );

  it.live.each([
    { copy: forkOf, name: "fork()" },
    {
      copy: async (box: SandboxHandle, signal: AbortSignal) =>
        await snapshotOf(box, "label", signal),
      name: "snapshot()",
    },
  ])(
    "leaves no folder and no record when the caller aborts $name before or while it copies",
    Effect.fnUntraced(function* leavesNothingOnAbort({ copy }) {
      const { base } = yield* createWorld;

      const endless = providerCopyingWith(
        { baseDir: base, fork: true, snapshots: true },
        (command) =>
          String.raw`trap : TERM INT; ${command} \"\$@\"; for to; do :; done; while :; do n=\$((n+1)); mkdir \"\$to/\$n\"; done`
      );

      const box = yield* destroyWhenScopeCloses(
        async () => await endless.create({})
      );

      const early = new AbortController();
      const stop = yield* abortOnceFolderAppears(base, early);

      expect(yield* rejection(async () => await copy(box, early.signal))).toBe(
        "the sandbox folder appeared"
      );

      yield* stop;

      const midway = new AbortController();

      const copying = yield* Effect.forkScoped(
        rejection(async () => await copy(box, midway.signal))
      );

      yield* eventually(
        sh('ls -d "$1"/*/home/9 || :', [base]),
        (found) => found !== "",
        "20 seconds"
      );

      midway.abort(new Error("while it copied"));

      expect(yield* Fiber.join(copying)).toBe("while it copied");
      expect(yield* foldersIn(base)).toHaveLength(1);
      expect(yield* recordsIn(base)).toBe(1);
    })
  );

  it.live.each([
    { isDurable: false, name: "no other option", optionsFor: () => ({}) },
    {
      isDurable: true,
      name: "removeOnDestroy: false",
      optionsFor: () => ({ removeOnDestroy: false }),
    },
    { isDurable: true, name: "dir", optionsFor: (dir: string) => ({ dir }) },
    {
      isDurable: false,
      name: "dir and removeOnDestroy: true",
      optionsFor: (dir: string) => ({ dir, removeOnDestroy: true }),
    },
  ])(
    "can be resumed and destroyed by its id in a new process, with $name",
    Effect.fnUntraced(function* resumesFork({ isDurable, optionsFor }) {
      const { base, dir } = yield* createWorld;

      const start = () =>
        nativeSandbox({ ...optionsFor(dir), baseDir: base, fork: true });

      yield* sh('echo mine > "$1/mine"', [dir]);

      const box = yield* destroyWhenScopeCloses(
        async () => await start().create({})
      );

      const fork = yield* Effect.promise(async () => await forkOf(box));

      yield* runInBox(fork, "echo forked > forked");

      const resumed = yield* Effect.promise(
        async () => await start().resume({ id: fork.id })
      );

      expect([
        resumed?.workspaceRoot,
        resumed?.capabilities.durableFilesystem,
        box.capabilities.durableFilesystem,
      ]).toStrictEqual([workspaceOf(fork), false, isDurable]);

      yield* Effect.promise(async () => {
        await start().destroy({ id: fork.id });
      });

      expect(yield* foldersIn(base)).toStrictEqual([
        box.id.slice(base.length + 1),
      ]);

      expect(yield* sh('cat "$1/mine"; ls "$1"', [dir])).toBe("mine\nmine\n");
    })
  );

  it.live(
    "is not resumed by a provider whose dir holds it, where no command could write its workspace",
    Effect.fnUntraced(function* refusesForkInDir() {
      const { base, root } = yield* createWorld;
      const link = `${root}-link`;

      const box = yield* destroyWhenScopeCloses(
        async () =>
          await nativeSandbox({ baseDir: base, fork: true }).create({})
      );

      const { id } = yield* destroyWhenScopeCloses(
        async () => await forkOf(box)
      );

      yield* Effect.acquireRelease(sh('ln -s "$1" "$2"', [root, link]), () =>
        sh('rm "$1"', [link]).pipe(Effect.orDie)
      );

      const resumedWith = (dir: string) =>
        Effect.promise(
          async () => await nativeSandbox({ baseDir: base, dir }).resume({ id })
        );

      expect([
        yield* resumedWith(root),
        yield* resumedWith(link),
        yield* resumedWith(`${id}/workspace`),
      ]).toStrictEqual([null, null, null]);

      const resumed = yield* resumedWith(`${root}/dir`);

      if (resumed === null) {
        throw new Error("the fork was not resumed");
      }

      yield* runInBox(resumed, "echo mine > mine");
    })
  );

  it.live(
    "works on a fork, gets no variables of the sandbox, and stays when its source goes",
    Effect.fnUntraced(function* forksFork() {
      const { base } = yield* createWorld;

      const box = yield* destroyWhenScopeCloses(
        async () =>
          await nativeSandbox({ baseDir: base, fork: true }).create({
            env: { FROM_CREATE: "set" },
          })
      );

      yield* runInBox(box, "echo one > one");

      const child = yield* destroyWhenScopeCloses(
        async () => await forkOf(box)
      );

      yield* runInBox(child, "echo two > two");

      const grandchild = yield* destroyWhenScopeCloses(
        async () => await forkOf(child)
      );

      yield* Effect.promise(async () => {
        await box.destroy();

        await child.destroy();
      });

      expect(
        yield* runInBox(grandchild, 'cat one two; echo "[$FROM_CREATE]"')
      ).toBe("one\ntwo\n[]\n");

      expect(yield* rejection(async () => await forkOf(box))).toContain(
        "was destroyed"
      );
    })
  );

  it.live(
    "leaves nothing when destroy() of its source comes first or during the copy",
    Effect.fnUntraced(function* endsWithItsSource() {
      const { base } = yield* createWorld;
      const provider = nativeSandbox({ baseDir: base, fork: true });

      for (const comesFirst of [true, false]) {
        const box = yield* destroyWhenScopeCloses(
          async () => await provider.create({})
        );

        const copied = rejection(async () => await forkOf(box));

        const destroyed = rejection(async () => {
          await box.destroy();
        });

        const results = yield* Effect.all(
          comesFirst ? [destroyed, copied] : [copied, destroyed],
          { concurrency: "unbounded" }
        );

        expect(comesFirst ? results : results.toReversed()).toStrictEqual([
          "resolved",
          expect.stringMatching(/sandbox .* was destroyed$/u),
        ]);

        expect(yield* foldersIn(base)).toStrictEqual([]);
        expect(yield* recordsIn(base)).toBe(0);
      }
    })
  );

  it.live.each([
    {
      copy: snapshotOf,
      destroy: async (_: SandboxProvider, box: SandboxHandle) => {
        await box.destroy();
      },
      name: "destroy() of the handle",
    },
    {
      copy: forkOf,
      destroy: async (provider: SandboxProvider, { id }: SandboxHandle) => {
        await provider.destroy({ id });
      },
      name: "destroy() by its id",
    },
    {
      copy: forkOf,
      destroy: async (provider: SandboxProvider) => {
        const next = await provider.create({ id: "box" });

        await next.destroy();
      },
      name: "create() with its name",
    },
  ])(
    "does not keep $name waiting while a copy lasts",
    Effect.fnUntraced(function* endsHeldCopy({ copy, destroy }) {
      const { base } = yield* createWorld;

      const provider = lastingCopies.providerOf({
        baseDir: base,
        fork: true,
        snapshots: true,
      });

      const box = yield* destroyWhenScopeCloses(
        async () => await provider.create({ id: "box" })
      );

      const holding = yield* Effect.promise(
        async () => await box.process.spawn(lastingCopies.command)
      );

      yield* Effect.promise(
        async () => await holding.stdout[Symbol.asyncIterator]().next()
      );

      const copying = yield* Effect.forkScoped(
        rejection(async () => await copy(box))
      );

      yield* eventually(
        foldersIn(base),
        ({ length }) => length === 2,
        "4 seconds"
      );

      const resumed = yield* Effect.promise(
        async () => await provider.resume({ id: box.id })
      );

      expect(resumed).toBe(box);

      yield* Effect.promise(async () => {
        await destroy(provider, box);
      });

      expect(yield* Fiber.join(copying)).toContain(`${box.id} was destroyed`);

      expect(yield* foldersIn(base)).toStrictEqual([]);
      expect(yield* recordsIn(base)).toBe(0);
    })
  );

  it.live(
    "runs several copies of one sandbox at the same time, and one destroy() stops them all",
    Effect.fnUntraced(function* copiesAtTheSameTime() {
      const { base } = yield* createWorld;

      const provider = providerPausingCopies({
        baseDir: base,
        fork: true,
        snapshots: true,
      });

      const box = yield* destroyWhenScopeCloses(
        async () => await provider.create({})
      );

      yield* runInBox(box, "echo mine > mine");

      const threeStarted = eventually(
        sh('find "$1" -path "*/workspace/started" | wc -l', [base]),
        (found) => Number(found) === 3,
        "10 seconds"
      );

      const fork = destroyWhenScopeCloses(async () => await forkOf(box));

      const finishing = yield* Effect.forkScoped(
        Effect.all(
          [fork, Effect.promise(async () => await snapshotOf(box)), fork],
          { concurrency: "unbounded" }
        )
      );

      yield* threeStarted;

      yield* sh(
        'for at in "$1"/*/workspace; do if [ -e "$at/started" ]; then : > "$at/go"; fi; done',
        [base]
      );

      const [, { id }] = yield* Fiber.join(finishing);

      expect(yield* sh('cat "$1"/*/workspace/mine', [base])).toBe(
        "mine\n".repeat(4)
      );

      const stopping = yield* Effect.forkScoped(
        Effect.all(
          [
            rejection(async () => await forkOf(box)),
            rejection(async () => await snapshotOf(box)),
            rejection(async () => await forkOf(box)),
          ],
          { concurrency: "unbounded" }
        )
      );

      yield* threeStarted;

      yield* Effect.promise(async () => {
        await box.destroy();
      });

      const ended: unknown = expect.stringMatching(
        /sandbox .* was destroyed$/u
      );

      expect(yield* Fiber.join(stopping)).toStrictEqual([ended, ended, ended]);

      yield* Effect.promise(async () => {
        await removeWith(provider, id);
      });

      expect(yield* foldersIn(base)).toHaveLength(2);
      expect(yield* recordsIn(base)).toBe(2);
    })
  );

  it.live(
    "refuses a baseDir in dir, where the copy would hold itself",
    Effect.fnUntraced(function* refusesBaseInDir() {
      const { dir } = yield* createWorld;
      const base = `${dir}/boxes`;

      const box = yield* destroyWhenScopeCloses(
        async () =>
          await nativeSandbox({ dir, baseDir: base, fork: true }).create({})
      );

      expect(yield* rejection(async () => await forkOf(box))).toContain(
        "choose a baseDir outside dir"
      );

      expect(yield* foldersIn(base)).toHaveLength(1);
    })
  );

  it.live(
    "is off without fork: true, and so is snapshot() without snapshots: true",
    Effect.fnUntraced(function* isOff() {
      const provider = nativeSandbox();

      const box = yield* destroyWhenScopeCloses(
        async () => await provider.create({})
      );

      const errors = yield* Effect.promise(
        async () => await Promise.allSettled([forkOf(box), snapshotOf(box)])
      );

      expect(
        errors.map(
          (result) =>
            result.status === "rejected" &&
            result.reason instanceof UnsupportedCapabilityError &&
            result.reason.capability
        )
      ).toStrictEqual(["fork", "snapshots"]);

      expect(provider.capabilities()).toMatchObject({
        fork: false,
        snapshots: false,
      });

      expect(provider).not.toHaveProperty("restoreSnapshot");
      expect(provider).not.toHaveProperty("deleteSnapshot");
    })
  );
});
