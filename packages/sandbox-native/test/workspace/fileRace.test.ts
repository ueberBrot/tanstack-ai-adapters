import { describe, expect, it } from "@effect/vitest";
import type { SandboxHandle } from "@tanstack/ai-sandbox";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";

import { isLinux, isSupported, nativeSandbox } from "../platform.test-utils.ts";
import {
  eventually,
  inSequence,
  isRunning,
  leaveTheGroup,
  onHost,
  stopProcess,
  withHostFileSystem,
} from "../sandbox.test-utils.ts";

const parts = 10;

const rounds = 20;

const roundsPerPart = rounds / parts;

const callsPerRound = 10;

const swapLoop = `
echo inside > inside.txt
perl -e 'while (1) { system("rm", "-rf", "w") if -d "w" && !-l "w"; unlink "w"; symlink $ENV{OUTSIDE}, "w"; unlink "w"; }' &
perl -e 'while (1) { unlink "r"; symlink $ENV{SECRET_FILE}, "r"; unlink "r"; link "inside.txt", "r"; }' &
perl -e 'while (1) { rmdir "l"; unlink "l"; symlink $ENV{SECRETS}, "l"; unlink "l"; mkdir "l"; }' &
wait`;

const watchParts = 10;

const watchRounds = 20;

const watchRoundsPerPart = watchRounds / watchParts;

const watchesPerRound = 10;

const moreWatchRounds = 10;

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

const pause = Effect.fnUntraced(function* pause(milliseconds: number) {
  yield* Effect.sleep(milliseconds);
});

const memoryFolder = isLinux ? { directory: "/dev/shm" } : {};

const raceFolders = Effect.gen(function* folders() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const root = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({
      ...memoryFolder,
      prefix: "seatbelt-race-",
    })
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

const swapperBox = Effect.fnUntraced(function* swapperBox(
  folders: RaceFolders
) {
  return yield* withHostFileSystem(
    Effect.acquireRelease(
      Effect.promise(
        async () =>
          await nativeSandbox({
            baseDir: folders.root,
            secrets: { deny: { files: [folders.secrets] } },
          }).create({})
      ),
      (box) =>
        Effect.promise(async () => {
          await box.destroy();
        })
    )
  );
});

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

const raceRound = async (box: SandboxHandle, round: number) =>
  await Promise.all(
    Array.from(
      { length: callsPerRound },
      async (_, call) => await raceOnce(box, round * callsPerRound + call)
    )
  );

const swapTrial = Effect.fnUntraced(function* swapTrial(
  provider: ReturnType<typeof nativeSandbox>,
  victim: string,
  trial: number
) {
  const files = Array.from(
    { length: 30 },
    (_, index) => `${victim}/${trial}/keep-${index}`
  );

  yield* onHost(fillVictim(`${victim}/${trial}`, files));

  const box = yield* Effect.promise(async () => await provider.create({}));

  yield* Effect.promise(async () => {
    await box.process.exec("mkfifo swapped");
  });

  const swapped = box.process.exec("cat swapped");

  const pids = yield* leaveTheGroup(
    box,
    swapWithLinksAfterDestroy(`${victim}/${trial}`)
  );

  const told = yield* Effect.promise(async () => await swapped);

  const [destroyed] = yield* Effect.promise(
    async () => await Promise.allSettled([box.destroy()])
  );

  yield* pause(50);

  for (const pid of pids) {
    stopProcess(pid);
  }

  yield* eventually(
    Effect.sync(() => pids.some(isRunning)),
    (someRun) => !someRun,
    "4 seconds"
  );

  const left = yield* onHost(
    Effect.gen(function* countVictim() {
      const fs = yield* FileSystem.FileSystem;

      return (yield* fs.readDirectory(`${victim}/${trial}`)).length;
    })
  );

  return {
    outcome: {
      destroyed:
        destroyed?.status === "rejected" &&
        Predicate.isTagged(destroyed.reason, "FoldersNotRemoved")
          ? "FoldersNotRemoved"
          : destroyed?.status,
      lost: files.length - left,
    },
    told,
  };
});

describe.skipIf(!isSupported)(
  "host file access while a command swaps symbolic links",
  () => {
    it.live.each(partNumbers(parts))(
      `never writes outside the workspace and never reads a denied file, part %i of ${parts}`,
      Effect.fnUntraced(function* neverWritesOutsideThe() {
        const folders = yield* withHostFileSystem(raceFolders);

        const box = yield* swapperBox(folders);

        yield* Effect.promise(async () => {
          await box.fs.write("r", "inside");
        });

        yield* Effect.promise(async () => {
          await box.fs.mkdir("l");
        });

        expect(
          yield* Effect.promise(async () => await raceOnce(box, -1))
        ).toStrictEqual({
          listed: false,
          read: false,
          wrote: true,
        });

        yield* Effect.promise(async () => {
          await box.process.spawn(swapLoop, {
            env: {
              OUTSIDE: folders.outside,
              SECRET_FILE: folders.secretFile,
              SECRETS: folders.secrets,
            },
          });
        });

        yield* eventually(
          Effect.promise(
            async () =>
              await settle(async () => await box.fs.exists("w/escaped--1.txt"))
          ),
          ({ value }) => value !== true,
          "2 seconds"
        );

        const results = yield* Effect.promise(
          async () =>
            await inSequence(
              roundsPerPart,
              async (round) => await raceRound(box, round)
            )
        );

        const calls = results.flat();

        const landedOutside = yield* onHost(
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
      })
    );

    it.live.each(partNumbers(watchParts))(
      `reports no file event from outside the sandbox through fs.watch while a command swaps the folder for a link, part %i of ${watchParts}`,
      Effect.fnUntraced(function* reportsNoFileEvent() {
        const folders = yield* withHostFileSystem(raceFolders);

        const box = yield* swapperBox(folders);

        const events: string[] = [];

        const swapper = yield* Effect.promise(
          async () =>
            await box.process.spawn(swapWatchedFolder, {
              env: { OUTSIDE: folders.outside, SECRETS: folders.secrets },
            })
        );

        const record = (event: { readonly path: string }) => {
          events.push(event.path);
        };

        const watchOnce = async () =>
          await settle(async () => await box.fs.watch?.("w", record));

        const watchRound = async () =>
          await Promise.all(Array.from({ length: watchesPerRound }, watchOnce));

        const isAccepted = (watches: Awaited<ReturnType<typeof watchRound>>) =>
          watches.some(({ value }) => value !== undefined);

        const planned = yield* Effect.promise(
          async () => await inSequence(watchRoundsPerPart, watchRound)
        );

        const watchers = planned.some(isAccepted)
          ? planned.flat()
          : yield* Effect.promise(watchRound).pipe(
              Effect.repeat({ times: moreWatchRounds, until: isAccepted })
            );

        yield* Effect.promise(async () => {
          await swapper.kill("SIGKILL");
        });

        yield* onHost(
          Effect.gen(function* touchOutside() {
            const fs = yield* FileSystem.FileSystem;

            yield* Effect.sleep(300);

            yield* fs.writeFileString(`${folders.outside}/activity`, "x");

            yield* fs.writeFileString(`${folders.secrets}/id_rsa`, "x");

            yield* Effect.sleep(1000);
          })
        );

        yield* Effect.promise(async () => {
          await Promise.all(
            watchers.map(async ({ value }) => await value?.stop())
          );
        });

        expect({
          accepted: isAccepted(watchers),
          outside: events.filter((path) => /activity|id_rsa/u.test(path)),
        }).toStrictEqual({ accepted: true, outside: [] });
      })
    );

    it.live.skipIf(leaverEndsWithItsCommand)(
      "removes only its own folders on destroy(), while a process that left its group swaps folders for links",
      Effect.fnUntraced(function* removesOnlyItsOwn() {
        const folders = yield* withHostFileSystem(raceFolders);

        const victim = `${folders.root}/victim`;
        const provider = nativeSandbox({ baseDir: `${folders.root}/boxes` });

        const trials = yield* Effect.forEach(
          Array.from({ length: swapTrials }, (_, trial) => trial),
          (trial) => swapTrial(provider, victim, trial),
          { concurrency: "unbounded" }
        );

        expect(trials.map(({ told }) => told)).toMatchObject(
          trials.map(() => ({ exitCode: 0, stdout: "swapped" }))
        );

        const outcomes = trials.map(({ outcome }) => outcome);

        expect(outcomes).toStrictEqual(
          outcomes.map(({ destroyed }) => ({
            destroyed:
              destroyed === "fulfilled" ? "fulfilled" : "FoldersNotRemoved",
            lost: 0,
          }))
        );
      })
    );
  }
);
