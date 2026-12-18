import { describe, expect, it } from "@effect/vitest";
import type { SandboxHandle } from "@tanstack/ai-sandbox";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";

import { isLinux, isSupported, nativeSandbox } from "../platform.test-utils.ts";
import {
  inSequence,
  leaveTheGroup,
  onHost,
  stopProcess,
  untilTestEnds,
} from "../sandbox.test-utils.ts";

const parts = 4;

const rounds = 20;

const roundsPerPart = rounds / parts;

const callsPerRound = 10;

const swapLoop = `
echo inside > inside.txt
perl -e 'while (1) { system("rm", "-rf", "w") if -d "w" && !-l "w"; unlink "w"; symlink $ENV{OUTSIDE}, "w"; unlink "w"; }' &
perl -e 'while (1) { unlink "r"; symlink $ENV{SECRET_FILE}, "r"; unlink "r"; link "inside.txt", "r"; }' &
perl -e 'while (1) { rmdir "l"; unlink "l"; symlink $ENV{SECRETS}, "l"; unlink "l"; mkdir "l"; }' &
wait`;

const watchParts = 4;

const watchRounds = 20;

const watchRoundsPerPart = watchRounds / watchParts;

const watchesPerRound = 10;

const swapWatchedFolder = `
mkdir RS
ln -s "$OUTSIDE" LOUT
ln -s "$SECRETS" LSEC
exec perl -e 'while (1) { rename("RS", "w"); rename("w", "RS"); rename("LOUT", "w"); rename("w", "LOUT"); rename("LSEC", "w"); rename("w", "LSEC"); }'`;

const swapTrials = 5;

const linksPerTrial = 40;

const swapWithLinksAfterDestroy = (victim: string) => `exec /usr/bin/perl -e '
my ($victim, $count) = @ARGV;
my @names = map { "v_$_" } 0..29;
sub fill { my $dir = shift; mkdir $dir; for my $name (@names) { open(my $f, ">", "$dir/$name") } }
sub tell_test { open(my $f, ">", "swapped"); print $f shift }
my $told;
eval {
  while (1) {
    for my $i (0..$count - 1) {
      fill("d$i") if !-e "d$i" && !-l "d$i";
      symlink($victim, "L$i") if !-e "L$i" && !-l "L$i";
      fill("L$i") if -d "L$i" && !-l "L$i";
      tell_test("swapped") if syscall(488, -2, "d$i", -2, "L$i", 2) == 0 && !$told++;
    }
  }
};
tell_test($@);' '${victim}' ${linksPerTrial}`;

const leaverEndsWithItsCommand = isLinux;

const fillVictim = (folder: string, files: readonly string[]) =>
  Effect.gen(function* writeVictimFiles() {
    const fs = yield* FileSystem.FileSystem;

    yield* fs.makeDirectory(folder, { recursive: true });

    yield* Effect.forEach(files, (file) => fs.writeFileString(file, "keep"), {
      discard: true,
    });
  });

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
          await nativeSandbox({
            secrets: { deny: { files: [folders.secrets] } },
          }).create({})
      ),
      (box) =>
        Effect.promise(async () => {
          await box.destroy();
        })
    )
  );

const partNumbers = (count: number) =>
  Array.from({ length: count }, (_, index) => index + 1);

const settle = async <A>(call: () => Promise<A>) => {
  try {
    return { value: await call() };
  } catch {
    return {};
  }
};

const raceOnce = async (box: SandboxHandle, index: number) => {
  const [written, read, listed] = await Promise.all([
    settle(async () => {
      await box.fs.write(`w/escaped-${index}.txt`, "x");

      return true;
    }),
    settle(async () => await box.fs.read("r")),
    settle(async () => await box.fs.list("l")),
  ]);

  return {
    listed: listed.value?.some(({ name }) => name === "id_ed25519"),
    read: read.value?.includes("SECRET-KEY"),
    wrote: written.value,
  };
};

describe.skipIf(!isSupported)(
  "host file access while a command swaps symbolic links",
  () => {
    it.for(partNumbers(parts))(
      `never writes outside the workspace and never reads a denied file, part %i of ${parts}`,
      async () => {
        const folders = await untilTestEnds(raceFolders);

        const box = await swapperBox(folders);

        await box.fs.write("r", "inside");

        await box.fs.mkdir("l");

        await expect(raceOnce(box, -1)).resolves.toStrictEqual({
          listed: false,
          read: false,
          wrote: true,
        });

        await box.process.spawn(swapLoop, {
          env: {
            OUTSIDE: folders.outside,
            SECRET_FILE: folders.secretFile,
            SECRETS: folders.secrets,
          },
        });

        const results = await inSequence(
          roundsPerPart,
          async (round) =>
            await Promise.all(
              Array.from(
                { length: callsPerRound },
                async (_, call) =>
                  await raceOnce(box, round * callsPerRound + call)
              )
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
      }
    );

    it.for(partNumbers(watchParts))(
      `reports no file event from outside the sandbox through fs.watch while a command swaps the folder for a link, part %i of ${watchParts}`,
      async () => {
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
          watchRoundsPerPart,
          async () =>
            await Promise.all(
              Array.from({ length: watchesPerRound }, watchOnce)
            )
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
      }
    );

    it.skipIf(leaverEndsWithItsCommand)(
      "removes only its own folders on destroy(), while a process that left its group swaps folders for links",
      async () => {
        const folders = await untilTestEnds(raceFolders);

        const victim = `${folders.root}/victim`;
        const provider = nativeSandbox({ baseDir: `${folders.root}/boxes` });

        const trials = await Promise.all(
          Array.from({ length: swapTrials }, async (_trialSlot, trial) => {
            const files = Array.from(
              { length: 30 },
              (_, index) => `${victim}/${trial}/keep-${index}`
            );

            await onHost(fillVictim(`${victim}/${trial}`, files));

            const box = await provider.create({});

            await box.process.exec("mkfifo swapped");

            const swapped = box.process.exec("cat swapped");

            const pids = await leaveTheGroup(
              box,
              swapWithLinksAfterDestroy(`${victim}/${trial}`)
            );

            await expect(swapped).resolves.toMatchObject({
              exitCode: 0,
              stdout: "swapped",
            });

            const [destroyed] = await Promise.allSettled([box.destroy()]);

            await pause(50);

            for (const pid of pids) {
              stopProcess(pid);
            }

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
      }
    );
  }
);
