import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";

import { seatbeltSandbox } from "../../src/seatbelt.ts";
import {
  inSequence,
  leaveTheGroup,
  onHost,
  stopProcess,
  untilTestEnds,
} from "./seatbelt.test-utils.ts";

const onMacos = process.platform === "darwin";

const rounds = 20;

const callsPerRound = 10;

const swapLoop = `
echo inside > inside.txt
perl -e 'while (1) { system("rm", "-rf", "w") if -d "w" && !-l "w"; unlink "w"; symlink $ENV{OUTSIDE}, "w"; unlink "w"; }' &
perl -e 'while (1) { unlink "r"; symlink $ENV{SECRET_FILE}, "r"; unlink "r"; link "inside.txt", "r"; }' &
perl -e 'while (1) { rmdir "l"; unlink "l"; symlink $ENV{SECRETS}, "l"; unlink "l"; mkdir "l"; }' &
wait`;

const watchRounds = 20;

const watchesPerRound = 10;

const swapWatchedFolder = `
mkdir RS
ln -s "$OUTSIDE" LOUT
ln -s "$SECRETS" LSEC
exec perl -e 'while (1) { rename("RS", "w"); rename("w", "RS"); rename("LOUT", "w"); rename("w", "LOUT"); rename("LSEC", "w"); rename("w", "LSEC"); }'`;

const swapTrials = 5;

const linksPerTrial = 40;

const swapWithLinksAfterDestroy = (victim: string) => `exec perl -e '
my ($victim, $count) = @ARGV;
my @names = map { "v_$_" } 0..29;
sub fill { my $dir = shift; mkdir $dir; for my $name (@names) { open(my $f, ">", "$dir/$name") } }
for my $i (0..$count - 1) { fill("d$i"); symlink($victim, "L$i"); }
while (1) {
  for my $i (0..$count - 1) {
    fill("d$i") if !-e "d$i" && !-l "d$i";
    symlink($victim, "L$i") if !-e "L$i" && !-l "L$i";
    fill("L$i") if -d "L$i" && !-l "L$i";
    syscall(488, -2, "d$i", -2, "L$i", 2);
  }
}' '${victim}' ${linksPerTrial}`;

const pause = async (milliseconds: number) => {
  await Effect.runPromise(Effect.sleep(milliseconds));
};

const raceFolders = Effect.gen(function* folders() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const root = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "seatbelt-race-" })
  );

  const secrets = path.join(root, "fake-ssh");
  const outside = path.join(root, "outside");
  const secretFile = path.join(secrets, "id_ed25519");

  yield* fs.makeDirectory(secrets);

  yield* fs.makeDirectory(outside);

  yield* fs.writeFileString(secretFile, "SECRET-KEY");

  return { outside, root, secretFile, secrets };
});

type RaceFolders = Effect.Success<typeof raceFolders>;

const swapperBox = async (folders: RaceFolders) =>
  await untilTestEnds(
    Effect.acquireRelease(
      Effect.promise(
        async () =>
          await seatbeltSandbox({
            secrets: { deny: { files: [folders.secrets] } },
          }).create({})
      ),
      (box) =>
        Effect.promise(async () => {
          await box.destroy();
        })
    )
  );

const settle = async <A>(call: () => Promise<A>) => {
  try {
    return { value: await call() };
  } catch {
    return {};
  }
};

describe.skipIf(!onMacos)(
  "host file access while a command swaps symbolic links",
  () => {
    it("never writes outside the workspace and never reads a denied file", async () => {
      const folders = await untilTestEnds(raceFolders);

      const box = await swapperBox(folders);

      await box.process.spawn(swapLoop, {
        env: {
          OUTSIDE: folders.outside,
          SECRET_FILE: folders.secretFile,
          SECRETS: folders.secrets,
        },
      });

      const results = await inSequence(
        rounds,
        async (round) =>
          await Promise.all(
            Array.from({ length: callsPerRound }, async (_, call) => {
              const index = round * callsPerRound + call;

              const [, read, listed] = await Promise.all([
                settle(async () => {
                  await box.fs.write(`w/escaped-${index}.txt`, "x");
                }),
                settle(async () => await box.fs.read("r")),
                settle(async () => await box.fs.list("l")),
              ]);

              return {
                listed: listed.value?.some(({ name }) => name === "id_ed25519"),
                read: read.value?.includes("SECRET-KEY"),
              };
            })
          )
      );

      const calls = results.flat();

      const landedOutside = await onHost(
        Effect.gen(function* countOutside() {
          const fs = yield* FileSystem.FileSystem;

          return (yield* fs.readDirectory(folders.outside)).length;
        })
      );

      expect({
        landedOutside,
        listedSecrets: calls.filter(({ listed }) => listed === true).length,
        readSecrets: calls.filter(({ read }) => read === true).length,
      }).toStrictEqual({
        landedOutside: 0,
        listedSecrets: 0,
        readSecrets: 0,
      });
    });

    it("reports no file event from outside the sandbox through fs.watch while a command swaps the folder for a link", async () => {
      const folders = await untilTestEnds(raceFolders);

      const box = await swapperBox(folders);

      const events: string[] = [];

      const swapper = await box.process.spawn(swapWatchedFolder, {
        env: { OUTSIDE: folders.outside, SECRETS: folders.secrets },
      });

      const record = (event: { readonly path: string }) => {
        events.push(event.path);
      };

      const watchOnce = async () =>
        await settle(async () => await box.fs.watch?.("w", record));

      const watchers = await inSequence(
        watchRounds,
        async () =>
          await Promise.all(Array.from({ length: watchesPerRound }, watchOnce))
      );

      await swapper.kill("SIGKILL");

      await onHost(
        Effect.gen(function* touchOutside() {
          const fs = yield* FileSystem.FileSystem;

          yield* Effect.sleep(300);

          yield* fs.writeFileString(`${folders.outside}/activity`, "x");

          yield* fs.writeFileString(`${folders.secrets}/id_rsa`, "x");

          yield* Effect.sleep(1000);
        })
      );

      await Promise.all(
        watchers.flat().map(async ({ value }) => await value?.stop())
      );

      expect({
        accepted: watchers.flat().some(({ value }) => value !== undefined),
        outside: events.filter((path) => /activity|id_rsa/u.test(path)),
      }).toStrictEqual({ accepted: true, outside: [] });
    });

    it("removes only its own folders on destroy(), while a process that left its group swaps folders for links", async () => {
      const folders = await untilTestEnds(raceFolders);

      const victim = `${folders.root}/victim`;
      const provider = seatbeltSandbox({ baseDir: `${folders.root}/boxes` });

      const trials = await Promise.all(
        Array.from({ length: swapTrials }, async (_trialSlot, trial) => {
          const files = Array.from(
            { length: 30 },
            (_, index) => `${victim}/${trial}/keep-${index}`
          );

          await onHost(
            Effect.gen(function* fillVictim() {
              const fs = yield* FileSystem.FileSystem;

              yield* fs.makeDirectory(`${victim}/${trial}`, {
                recursive: true,
              });

              yield* Effect.all(
                files.map((file) => fs.writeFileString(file, "keep"))
              );
            })
          );

          const box = await provider.create({});

          const pid = await leaveTheGroup(
            box,
            swapWithLinksAfterDestroy(`${victim}/${trial}`)
          );

          await pause(300);

          const [destroyed] = await Promise.allSettled([box.destroy()]);

          await pause(50);

          stopProcess(pid);

          const left = await onHost(
            Effect.gen(function* countVictim() {
              const fs = yield* FileSystem.FileSystem;

              return (yield* fs.readDirectory(`${victim}/${trial}`)).length;
            })
          );

          return {
            destroyed:
              destroyed?.status === "rejected" &&
              Predicate.isTagged(destroyed.reason, "FoldersNotRemoved")
                ? "FoldersNotRemoved"
                : destroyed?.status,
            lost: files.length - left,
          };
        })
      );

      expect(trials).toStrictEqual(
        trials.map(({ destroyed }) => ({
          destroyed:
            destroyed === "fulfilled" ? "fulfilled" : "FoldersNotRemoved",
          lost: 0,
        }))
      );
    });
  }
);
