import { describe, expect, it } from "@effect/vitest";
import type { SandboxProvider } from "@tanstack/ai-sandbox";
import * as Effect from "effect/Effect";
import { pipe } from "effect/Function";

import { quote } from "../../native.test-utils.ts";
import { isSupported, nativeSandbox } from "../../platform.test-utils.ts";
import type { NativeSandboxOptions } from "../../platform.test-utils.ts";
import { destroyWhenScopeCloses } from "../../sandbox.test-utils.ts";
import {
  attackOn,
  createWorld,
  foldersIn,
  forkOf,
  homeOf,
  providerPausingCopies,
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
  whilePaused,
  workspaceOf,
} from "./copies.test-utils.ts";

const snapshotting = (options: NativeSandboxOptions) =>
  nativeSandbox({ snapshots: true, ...options });

const filled = Effect.fnUntraced(function* createFilled(
  options: NativeSandboxOptions,
  input: Parameters<SandboxProvider["create"]>[0] = {}
) {
  const box = yield* destroyWhenScopeCloses(
    async () => await snapshotting(options).create(input)
  );

  yield* runInBox(
    box,
    `mkdir src; echo one > src/one; echo 'echo ran' > src/run.sh; chmod 755 src/run.sh; ln -s src/one link; echo login > "$HOME/login"; chmod 600 "$HOME/login"`
  );

  return box;
});

describe.skipIf(!isSupported)("snapshots", () => {
  it.live(
    "keep the files, links and modes when the sandbox goes, and restore them more than once in a new process",
    Effect.fnUntraced(function* restores() {
      const { base } = yield* createWorld;
      const options = { baseDir: base };
      const box = yield* filled(options, { env: { FROM_CREATE: "set" } });
      const workspace = yield* treeOf(workspaceOf(box));
      const home = yield* treeOf(homeOf(box));

      const { id, label } = yield* Effect.promise(
        async () => await snapshotOf(box, "before")
      );

      expect(label).toBe("before");

      yield* runInBox(box, "echo later > src/one");

      yield* Effect.promise(async () => {
        await box.destroy();
      });

      for (const value of ["first", "second"]) {
        const restored = yield* destroyWhenScopeCloses(
          async () =>
            await restoreWith(snapshotting(options), {
              env: { FROM_RESTORE: value },
              snapshotId: id,
            })
        );

        expect(yield* treeOf(workspaceOf(restored))).toBe(workspace);
        expect(yield* treeOf(homeOf(restored))).toBe(home);

        expect(
          yield* runInBox(
            restored,
            'src/run.sh; echo "$FROM_RESTORE [$FROM_CREATE]"; echo changed > src/one'
          )
        ).toBe(`ran\n${value} []\n`);

        yield* Effect.promise(async () => {
          await restored.destroy();
        });
      }

      yield* Effect.promise(async () => {
        await removeWith(snapshotting(options), id);

        await removeWith(snapshotting(options), id);
      });

      expect(yield* foldersIn(base)).toStrictEqual([]);
      expect(yield* recordsIn(base)).toBe(0);
    })
  );

  it.live.each([
    { put: 'echo mine > "$HOME/Library"', what: "a file" },
    { put: 'ln -s missing "$HOME/Library"', what: "a link to nothing" },
  ])(
    "restore, like resume() and fork(), a sandbox that has $what in place of ~/Library",
    Effect.fnUntraced(function* restoresWithoutLibrary({ put }) {
      const { base } = yield* createWorld;
      const options = { baseDir: base, fork: true };
      const box = yield* filled(options);

      yield* runInBox(box, `rm -r "$HOME/Library"; ${put}`);

      const { id } = yield* Effect.promise(async () => await snapshotOf(box));

      const opened = [
        async () => await forkOf(box),
        async () =>
          await restoreWith(snapshotting(options), { snapshotId: id }),
        async () => await snapshotting(options).resume({ id: box.id }),
      ];

      const outcomes = yield* pipe(
        opened,
        Effect.forEach((open) =>
          rejection(async () => {
            const made = await open();

            const result = await made?.process.exec("cat src/one");

            await made?.destroy();

            expect(result?.stdout).toBe("one\n");
          })
        )
      );

      expect(outcomes).toStrictEqual(["resolved", "resolved", "resolved"]);
    })
  );

  it.live(
    "are no sandboxes: resume() gives null, destroy() leaves them, and deleteSnapshot() removes nothing else",
    Effect.fnUntraced(function* wrongKindOfId() {
      const { base, root } = yield* createWorld;
      const provider = snapshotting({ baseDir: base });
      const box = yield* filled({ baseDir: base });

      const { id } = yield* Effect.promise(async () => await snapshotOf(box));

      const other = `${root}/other`;

      yield* sh('mkdir "$1"; cp -R "$2" "$1/$(basename "$2")"', [other, id]);

      const copied = `${other}/${id.slice(base.length + 1)}`;

      expect(
        yield* Effect.promise(async () => await provider.resume({ id }))
      ).toBeNull();

      yield* Effect.promise(async () => {
        await provider.destroy({ id });

        await removeWith(provider, box.id);

        await removeWith(provider, copied);

        await removeWith(provider, `${id}/workspace`);

        await removeWith(provider, "no-path");
      });

      expect([yield* foldersIn(base), yield* foldersIn(other)]).toMatchObject([
        { length: 2 },
        { length: 1 },
      ]);

      for (const wrong of [
        box.id,
        copied,
        "no-path",
        `${base}/tanstack-sandbox-abc123`,
      ]) {
        const message = yield* rejection(
          async () => await restoreWith(provider, { snapshotId: wrong })
        );

        expect(message).toMatch(
          /cannot restore the snapshot .*destroy\(\{ threadId, runId \}\)/u
        );
      }

      yield* sh('mv "$1" "$1-old" && mkdir "$1" "$1/home" "$1/workspace"', [
        id,
      ]);

      expect(
        yield* rejection(
          async () => await restoreWith(provider, { snapshotId: id })
        )
      ).toContain("cannot restore the snapshot");

      yield* Effect.promise(async () => {
        await removeWith(provider, id);
      });

      expect(yield* foldersIn(base)).toHaveLength(3);
    })
  );

  it.live(
    "keep the model hosts of their adapter, and need the same network options",
    Effect.fnUntraced(function* keepsAccess() {
      const { base } = yield* createWorld;
      const network = { allow: ["example.com"] };
      const options = { baseDir: base, network };
      const box = yield* filled(options, { adapterName: "claude-code" });

      const { id } = yield* Effect.promise(async () => await snapshotOf(box));

      const restored = yield* destroyWhenScopeCloses(
        async () => await restoreWith(snapshotting(options), { snapshotId: id })
      );

      const [before, after] = yield* Effect.forEach([box, restored], (made) =>
        recordFieldsOf(made.id)
      );

      expect(after).toMatchObject({
        adapter: "claude-code",
        mount: "Clone",
        network: true,
      });

      expect(after?.["networkGrant"]).toStrictEqual(before?.["networkGrant"]);

      for (const changed of [
        { baseDir: base },
        { baseDir: base, network: { allow: ["example.com", "example.org"] } },
        { baseDir: base, network: { ...network, allowLocalBinding: true } },
      ]) {
        expect(
          yield* rejection(
            async () =>
              await restoreWith(snapshotting(changed), { snapshotId: id })
          )
        ).toContain("it was made with other network options");
      }
    })
  );

  it.live(
    "never allow more network or writes than the snapshot and the policy",
    Effect.fnUntraced(function* neverWidensAccess() {
      const { base } = yield* createWorld;
      const options = { baseDir: base, network: { allow: ["example.com"] } };
      const box = yield* filled(options);

      const { id } = yield* Effect.promise(async () => await snapshotOf(box));

      const offline = yield* destroyWhenScopeCloses(
        async () =>
          await snapshotting(options).create({
            policy: { capabilities: { network: "deny" } },
          })
      );

      const closed = yield* Effect.promise(
        async () => await snapshotOf(offline)
      );

      const narrowed = yield* destroyWhenScopeCloses(
        async () =>
          await restoreWith(snapshotting({ baseDir: base }), {
            policy: {
              capabilities: { fileWrite: "deny", network: "deny" },
            },
            snapshotId: id,
          })
      );

      expect(yield* recordFieldsOf(narrowed.id)).toMatchObject({
        network: false,
        writeWorkspace: false,
      });

      const { stdout } = yield* run(
        narrowed,
        'echo no > src/one; cat src/one; echo "[$HTTP_PROXY]"'
      );

      expect(stdout).toBe("one\n[]\n");

      const still = yield* destroyWhenScopeCloses(
        async () =>
          await restoreWith(snapshotting(options), {
            policy: {
              capabilities: { network: "allow" },
            },
            snapshotId: closed.id,
          })
      );

      expect(yield* recordFieldsOf(still.id)).toMatchObject({ network: false });
    })
  );

  it.live(
    "cannot be written while it is made, by a command that starts during the copy",
    Effect.fnUntraced(function* cannotBeWrittenHalfMade() {
      const { base } = yield* createWorld;

      const pausing = providerPausingCopies({ baseDir: base, snapshots: true });

      const box = yield* destroyWhenScopeCloses(
        async () => await pausing.create({})
      );

      const writer = yield* destroyWhenScopeCloses(
        async () =>
          await nativeSandbox({
            baseDir: base,
            filesystem: { allowWrite: [base] },
          }).create({})
      );

      yield* runInBox(box, "echo one > one");

      const before = yield* treeOf(workspaceOf(box));

      const { acted, half, made } = yield* whilePaused(
        base,
        async () => await snapshotOf(box),
        (folder) => run(writer, attackOn(folder, "started"))
      );

      expect(acted.stdout).toBe("tried\n");
      expect(half).toBe(`${made.id}/workspace`);
      expect(yield* treeOf(half)).toBe(before);
    })
  );

  it.live(
    "cannot be changed by a command, also when filesystem.allowWrite holds their folder",
    Effect.fnUntraced(function* cannotBeWritten() {
      const { base } = yield* createWorld;
      const box = yield* filled({ baseDir: base });

      const { id } = yield* Effect.promise(async () => await snapshotOf(box));

      const before = yield* treeOf(id);

      const attack = attackOn(id, "workspace/src/one");

      const writer = yield* destroyWhenScopeCloses(
        async () =>
          await nativeSandbox({
            baseDir: base,
            filesystem: { allowWrite: [base] },
          }).create({})
      );

      const restored = yield* destroyWhenScopeCloses(
        async () =>
          await restoreWith(snapshotting({ baseDir: base }), { snapshotId: id })
      );

      yield* runInBox(restored, `ln -s ${quote(id)} into`);

      for (const attacker of [box, writer, restored]) {
        expect((yield* run(attacker, attack)).stdout).toBe("tried\n");
      }

      yield* run(restored, "echo changed > into/workspace/src/one");

      expect(yield* treeOf(id)).toBe(before);

      expect(
        yield* rejection(
          async () =>
            await snapshotting({
              baseDir: base,
              filesystem: { allowWrite: [base] },
            }).create({})
        )
      ).toContain("choose a baseDir outside filesystem.allowWrite");
    })
  );
});
