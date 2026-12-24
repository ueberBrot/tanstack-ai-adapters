import { describe, expect, it } from "@effect/vitest";
import { UnsupportedCapabilityError } from "@tanstack/ai-sandbox";
import type { SandboxHandle } from "@tanstack/ai-sandbox";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import {
  isLinux,
  isSupported,
  native,
  nativeSandbox,
} from "../../platform.test-utils.ts";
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
  recordsIn,
  rejection,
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

describe.skipIf(!isSupported)("fork()", () => {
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

  it.live(
    "leaves nothing when the caller aborts while the copy writes",
    Effect.fnUntraced(function* leavesNothingOfBusyCopy() {
      const { base } = yield* createWorld;

      const busy = providerCopyingWith(
        { baseDir: base, fork: true },
        () =>
          String.raw`trap : TERM INT; for to; do :; done; while :; do n=\$((n+1)); mkdir \"\$to/\$n\"; done`
      );

      const box = yield* destroyWhenScopeCloses(
        async () => await busy.create({})
      );

      yield* runInBox(box, "echo one > one");

      const controller = new AbortController();

      const copying = yield* Effect.forkScoped(
        rejection(async () => await forkOf(box, controller.signal))
      );

      yield* eventually(
        sh('find "$1" -path "*/9"', [base]),
        (found) => found !== "",
        "4 seconds"
      );

      controller.abort();

      expect(yield* Fiber.join(copying)).not.toBe("resolved");
      expect(yield* foldersIn(base)).toHaveLength(1);
      expect(yield* recordsIn(base)).toBe(1);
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

  it.live(
    "takes nothing that a command holds in dir for a denied path that is missing, also when the command ends during the copy",
    Effect.fnUntraced(function* leavesStandInsOut() {
      const { base, dir } = yield* createWorld;

      yield* sh('echo mine > "$1/mine"', [dir]);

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

      yield* sh('chmod 700 "$1/closed"', [workspaceOf(closed)]);

      expect(messages).toStrictEqual([
        expect.stringMatching(/cannot copy .*No space left on device$/u),
        expect.stringMatching(/cannot copy .*No space left on device$/u),
        expect.stringMatching(/cannot copy .*closed.*Permission denied/su),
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
          String.raw`${command} \"\$@\"; for to; do :; done; while :; do mkdir -p \"\$to/late\"; echo late > \"\$to/late/file\"; done`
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
        sh('ls "$1"/*/home/late/file || :', [base]),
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
    "waits for a destroy() of its source that came first, and lets a later one wait",
    Effect.fnUntraced(function* takesTurns() {
      const { base } = yield* createWorld;
      const provider = nativeSandbox({ baseDir: base, fork: true });

      const box = yield* destroyWhenScopeCloses(
        async () => await provider.create({})
      );

      yield* runInBox(box, "echo one > one");

      const [fork, removed] = yield* Effect.promise(
        async () => await Promise.all([forkOf(box), box.destroy()])
      );

      yield* destroyWhenScopeCloses(async () => await Promise.resolve(fork));

      expect(removed).toBeUndefined();
      expect(yield* runInBox(fork, "cat one")).toBe("one\n");
      expect(yield* foldersIn(base)).toHaveLength(1);

      const [gone, late] = yield* Effect.promise(
        async () => await Promise.allSettled([fork.destroy(), forkOf(fork)])
      );

      expect([gone.status, late.status]).toStrictEqual([
        "fulfilled",
        "rejected",
      ]);

      expect(yield* foldersIn(base)).toStrictEqual([]);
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
