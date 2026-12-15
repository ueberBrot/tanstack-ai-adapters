import { afterEach, describe, expect, it } from "@effect/vitest";

import {
  NativeSandboxUnavailableError,
  seatbeltSandbox,
} from "../../src/seatbelt.ts";

const realPlatform = process.platform;

const pretendPlatform = (platform: string) => {
  Object.defineProperty(process, "platform", { value: platform });
};

const call = () => seatbeltSandbox();

describe("the host check", () => {
  afterEach(() => {
    pretendPlatform(realPlatform);
  });

  it.each([
    { hint: "bubblewrapSandbox()", platform: "linux" },
    { hint: "win32", platform: "win32" },
  ])("throws on $platform and names $hint", ({ hint, platform }) => {
    pretendPlatform(platform);

    expect(call).toThrow(NativeSandboxUnavailableError);
    expect(call).toThrow(hint);

    expect(call).toThrow(
      expect.objectContaining({ reason: "unsupported-platform" })
    );
  });
});
