import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import { Platform } from "../../../src/platform/platform.ts";
import { systemFailure } from "../../../src/platform/systemFailure.ts";
import { createProvider } from "../../../src/sandbox/provider.ts";
import { isSupported, native } from "../../platform.test-utils.ts";
import { textOf } from "../../sandbox.test-utils.ts";

const tooLarge = "x".repeat(1_500_000);

const providerWith = (
  change: (platform: Platform["Service"]) => Partial<Platform["Service"]>
) =>
  createProvider(
    native.name,
    Layer.effect(
      Platform,
      Platform.useSync((platform) =>
        Platform.of({ ...platform, ...change(platform) })
      )
    ).pipe(Layer.provide(native.layer)),
    Result.getOrThrow(native.decodeOptions({}))
  );

const countingStarts = () => {
  let starts = 0;

  return {
    provider: providerWith((platform) => ({
      command: (rules) => {
        const launchOf = platform.command(rules);

        return (command, surroundings) => {
          starts += 1;

          return launchOf(command, surroundings);
        };
      },
    })),
    starts: () => starts,
  };
};

const failingNextStart = () => {
  let failures = 0;

  return {
    failNextStart: () => {
      failures = 1;
    },
    provider: providerWith((platform) => ({
      canStartAgain: () => true,
      groupOf: (handle) =>
        Effect.suspend(() => {
          failures -= 1;

          return failures === 0
            ? Effect.fail(
                systemFailure("Unknown", { method: "start", module: "test" })
              )
            : platform.groupOf(handle);
        }),
    })),
  };
};

describe.skipIf(!isSupported)("a command that cannot start", () => {
  it.each([
    { command: ":", env: { LARGE: tooLarge }, part: "environment" },
    { command: `: ${tooLarge}`, env: {}, part: "text" },
  ])(
    "is started once when its $part is too large",
    async ({ command, env }) => {
      const { provider, starts } = countingStarts();

      const box = await provider.create({});

      try {
        await expect(box.process.exec(command, { env })).rejects.toThrow(
          /^Unknown: (?:ChildProcess\.spawn |bubblewrap\.start: bwrap: execvp )/u
        );

        expect(starts()).toBe(1);
      } finally {
        await box.destroy();
      }
    }
  );
});

describe.skipIf(!isSupported)("a command that starts again", () => {
  it("gets the whole input of spawn()", async () => {
    const { failNextStart, provider } = failingNextStart();

    const box = await provider.create({});

    try {
      failNextStart();

      const child = await box.process.spawn("cat; echo end");

      await child.stdin.write("hello\n");

      await child.stdin.end();

      await expect(textOf(child.stdout)).resolves.toBe("hello\nend\n");
    } finally {
      await box.destroy();
    }
  });
});
