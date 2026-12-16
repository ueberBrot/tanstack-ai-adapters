import { describe, expect, it } from "@effect/vitest";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import { Platform } from "../../src/platform/platform.ts";
import { makeProvider } from "../../src/sandbox/provider.ts";
import { isSupported, native, nativeSandbox } from "../platform.test-utils.ts";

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
    provider: makeProvider(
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

  it("is refused when a masked value does not fit into a header, without repeating the value", async () => {
    const box = await nativeSandbox({
      network: { allow: ["api.example.com"] },
      secrets: { mask: { KEY: ["api.example.com"] } },
    }).create({});

    try {
      await expect(
        box.process.exec(":", { env: { KEY: "real\nvalue" } })
      ).rejects.toThrow(
        /^secrets\.mask: the value of KEY cannot go into a request header, because it has a line break or another character that is not printable ASCII$/u
      );
    } finally {
      await box.destroy();
    }
  });
});
