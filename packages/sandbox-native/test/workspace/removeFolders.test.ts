import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { isSupported, nativeSandbox } from "../platform.test-utils.ts";
import { onHost } from "../sandbox.test-utils.ts";

const lockBelow = (levels: number) =>
  `perl -e 'my $name = "d" x 200; for (1..${levels}) { mkdir $name or die $!; chdir $name or die $!; } mkdir "locked" or die $!; mkdir "locked/in" or die $!; chmod 0, "locked" or die $!;'`;

describe.skipIf(!isSupported)("destroy()", () => {
  it.live.each([
    { levels: 1, where: "in the workspace" },
    {
      levels: 24,
      where: "below more folders than the system takes in one path",
    },
  ])(
    "removes the folders of a sandbox with a folder without rights $where",
    Effect.fnUntraced(function* removesLockedFolder({ levels }) {
      const { exitCode, id } = yield* Effect.promise(async () => {
        const box = await nativeSandbox({}).create({});

        const made = await box.process.exec(lockBelow(levels));

        await box.destroy();

        return { exitCode: made.exitCode, id: box.id };
      });

      const isLeft = yield* onHost(
        FileSystem.FileSystem.use((fs) => fs.exists(id))
      );

      expect({ exitCode, isLeft }).toStrictEqual({
        exitCode: 0,
        isLeft: false,
      });
    })
  );
});
