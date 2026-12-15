import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { unsupportedPlatform } from "../../src/availability.ts";
import {
  NativeSandboxUnavailableError,
  seatbeltSandbox,
} from "../../src/seatbelt.ts";

const OtherPlatform = Schema.String.check(
  Schema.makeFilter((platform) => platform !== "darwin")
);

const realPlatform = process.platform;

const pretendPlatform = (platform: string) => {
  Object.defineProperty(process, "platform", { value: platform });
};

describe("the host check", () => {
  afterEach(() => {
    pretendPlatform(realPlatform);
  });

  it.prop(
    "refuses every operating system but macOS",
    [OtherPlatform],
    ([platform]) => {
      const error = unsupportedPlatform(platform);

      return (
        error instanceof NativeSandboxUnavailableError &&
        error.reason === "unsupported-platform" &&
        error.message.includes(platform === "linux" ? "Linux" : platform)
      );
    }
  );

  it("accepts macOS", () => {
    expect(unsupportedPlatform("darwin")).toBeUndefined();
  });

  it("points to bubblewrapSandbox() on Linux", () => {
    pretendPlatform("linux");

    expect(() => seatbeltSandbox()).toThrow(NativeSandboxUnavailableError);
    expect(() => seatbeltSandbox()).toThrow(/bubblewrapSandbox\(\)/u);
  });

  it("names the platform on Windows", () => {
    pretendPlatform("win32");

    expect(() => seatbeltSandbox()).toThrow(
      expect.objectContaining({
        name: "NativeSandboxUnavailableError",
        reason: "unsupported-platform",
      })
    );
  });
});
