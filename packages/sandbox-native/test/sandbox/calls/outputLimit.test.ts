import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { Platform } from "../../../src/platform/platform.ts";
import {
  isLinux,
  isSupported,
  native,
  nativeSandbox,
} from "../../platform.test-utils.ts";
import {
  destroyWhenScopeCloses,
  providerWith,
} from "../../sandbox.test-utils.ts";
import { runInBox } from "../copies/copies.test-utils.ts";
import { endOf } from "./calls.test-utils.ts";

const limit = 100 * 1024 * 1024;

const makeLarge = `perl -e 'open(my $f, ">", "large") or die; truncate($f, ${limit + 1}) or die'`;

const readTooLarge = `${native.name}: read "large" failed: the output is larger than the limit of 100 MiB`;

type Group = Option.Option.Value<
  Effect.Success<ReturnType<Platform["Service"]["groupOf"]>>
>;

const reportingTo = (report: Effect.Effect<void>) => (group: Group) => ({
  ...group,
  ended: Effect.tap(group.ended, report),
});

describe.skipIf(!isSupported)("output above 100 MiB", () => {
  it.live.each(["read", "readBytes"] as const)(
    "rejects a sandbox.fs.%s() of a file that a command made larger, also a sparse one",
    Effect.fnUntraced(function* limitsRead(method) {
      const box = yield* destroyWhenScopeCloses(
        async () => await nativeSandbox().create({})
      );

      yield* runInBox(box, makeLarge);

      expect(
        yield* endOf(
          async (signal) => await box.fs[method]("large", { signal })
        )
      ).toBe(readTooLarge);
    })
  );

  it.live.each([
    { name: "stdout", redirect: "" },
    { name: "stderr", redirect: " >&2" },
  ])(
    "stops the command of an exec() whose $name is larger, and names spawn()",
    Effect.fnUntraced(function* limitsExec({ redirect }) {
      const box = yield* destroyWhenScopeCloses(
        async () => await nativeSandbox().create({})
      );

      expect(
        yield* endOf(
          async (signal) =>
            await box.process.exec(
              `head -c ${limit + 1} /dev/zero${redirect}; exec sleep 60`,
              { signal }
            )
        )
      ).toBe(
        `${native.name}: exec() stopped the command: the output is larger than the limit of 100 MiB. Use spawn(), which streams the output`
      );
    })
  );

  it.live.skipIf(!isLinux)(
    "rejects a sandbox.fs.read() only after the first process of its sandbox is gone",
    Effect.fnUntraced(function* endsTheProgram() {
      const events: string[] = [];

      const reportEnd = Effect.sync(() => {
        events.push("the sandbox ended");
      });

      const provider = providerWith(({ groupOf }) => ({
        groupOf: (handle) =>
          Effect.map(groupOf(handle), Option.map(reportingTo(reportEnd))),
      }));

      const box = yield* destroyWhenScopeCloses(
        async () => await provider.create({})
      );

      yield* runInBox(box, makeLarge);

      events.length = 0;

      events.push(
        yield* endOf(async (signal) => await box.fs.read("large", { signal }))
      );

      expect(events).toStrictEqual(["the sandbox ended", readTooLarge]);
    })
  );
});
