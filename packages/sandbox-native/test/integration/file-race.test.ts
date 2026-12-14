import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { seatbeltSandbox } from "../../src/seatbelt.ts";
import { inSequence, isRunning, onHost } from "./seatbelt.test-utils.ts";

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

const swapWithLinksAfterDestroy = (victim: string) => `perl -MPOSIX -e '
my ($victim, $count) = @ARGV;
my $first = fork();
if ($first) { waitpid($first, 0); exit 0 }
POSIX::setsid();
my $pid = fork();
if ($pid) { print "$pid\\n"; exit 0 }
close STDOUT; close STDERR; close STDIN;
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

const hostFolders = onHost(
  Effect.gen(function* folders() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const root = yield* fs.realPath(
      yield* fs.makeTempDirectory({ prefix: "seatbelt-race-" })
    );

    const secrets = path.join(root, "fake-ssh");
    const outside = path.join(root, "outside");
    const secretFile = path.join(secrets, "id_ed25519");

    yield* fs.makeDirectory(secrets);

    yield* fs.makeDirectory(outside);

    yield* fs.writeFileString(secretFile, "SECRET-KEY");

    return { outside, root, secretFile, secrets };
  })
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
    let folders: Awaited<typeof hostFolders>;

    beforeAll(async () => {
      folders = await hostFolders;
    });

    afterAll(async () => {
      await onHost(
        Effect.gen(function* removeFolders() {
          const fs = yield* FileSystem.FileSystem;

          yield* fs.remove(folders.root, { recursive: true });
        })
      );
    });

    it("never writes outside the workspace and never reads a denied file", async () => {
      const box = await seatbeltSandbox({
        secrets: { deny: { files: [folders.secrets] } },
      }).create({});

      const swapper = await box.process.spawn(swapLoop, {
        env: {
          OUTSIDE: folders.outside,
          SECRET_FILE: folders.secretFile,
          SECRETS: folders.secrets,
        },
      });

      try {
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
                  listed: listed.value?.some(
                    ({ name }) => name === "id_ed25519"
                  ),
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
      } finally {
        await swapper.kill("SIGKILL");

        await box.destroy();
      }
    });

    it("reports no file event from outside the sandbox through fs.watch while a command swaps the folder for a link", async () => {
      const box = await seatbeltSandbox({
        secrets: { deny: { files: [folders.secrets] } },
      }).create({});

      const events: string[] = [];

      const swapper = await box.process.spawn(swapWatchedFolder, {
        env: { OUTSIDE: folders.outside, SECRETS: folders.secrets },
      });

      const record = (event: { readonly path: string }) => {
        events.push(event.path);
      };

      const watchOnce = async () =>
        await settle(async () => await box.fs.watch?.("w", record));

      try {
        const watchers = await inSequence(
          watchRounds,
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
      } finally {
        await box.destroy();
      }
    });

    it("removes only its own folders on destroy(), while a process that left its group swaps folders for links", async () => {
      const victim = `${folders.root}/victim`;
      const provider = seatbeltSandbox({ baseDir: `${folders.root}/boxes` });

      const lost = await Promise.all(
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

          const { stdout } = await box.process.exec(
            swapWithLinksAfterDestroy(`${victim}/${trial}`)
          );

          const pid = Number(stdout.trim());

          try {
            await pause(300);

            await box.destroy();

            await pause(50);
          } finally {
            if (isRunning(pid)) {
              process.kill(pid, "SIGKILL");
            }
          }

          const left = await onHost(
            Effect.gen(function* countVictim() {
              const fs = yield* FileSystem.FileSystem;

              return (yield* fs.readDirectory(`${victim}/${trial}`)).length;
            })
          );

          return files.length - left;
        })
      );

      expect(lost).toStrictEqual(lost.map(() => 0));
    });
  }
);
