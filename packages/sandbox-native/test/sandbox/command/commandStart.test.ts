import { describe, expect, it } from "@effect/vitest";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import { Platform } from "../../../src/platform/platform.ts";
import { createProvider } from "../../../src/sandbox/provider.ts";
import { isSupported, native } from "../../platform.test-utils.ts";

const tooLarge = "x".repeat(1_500_000);

const countingStarts = () => {
  let starts = 0;

  const layer = Layer.effect(
    Platform,
    Platform.useSync((platform) =>
      Platform.of({
        ...platform,
        command: (rules) => {
          const launchOf = platform.command(rules);

          return (command, surroundings) => {
            starts += 1;

            return launchOf(command, surroundings);
          };
        },
      })
    )
  ).pipe(Layer.provide(native.layer));

  return {
    provider: createProvider(
      native.name,
      layer,
      Result.getOrThrow(native.decodeOptions({}))
    ),
    starts: () => starts,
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
