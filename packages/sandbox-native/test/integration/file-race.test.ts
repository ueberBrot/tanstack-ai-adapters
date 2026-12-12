import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { seatbeltSandbox } from "../../src/seatbelt.ts";
import { inSequence, onHost } from "./seatbelt.test-utils.ts";

const onMacos = process.platform === "darwin";

const rounds = 20;

const callsPerRound = 10;

const swapLoop = `
echo inside > inside.txt
perl -e 'while (1) { system("rm", "-rf", "w") if -d "w" && !-l "w"; unlink "w"; symlink $ENV{OUTSIDE}, "w"; unlink "w"; }' &
perl -e 'while (1) { unlink "r"; symlink $ENV{SECRET_FILE}, "r"; unlink "r"; link "inside.txt", "r"; }' &
perl -e 'while (1) { rmdir "l"; unlink "l"; symlink $ENV{SECRETS}, "l"; unlink "l"; mkdir "l"; }' &
wait`;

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
  }
);
