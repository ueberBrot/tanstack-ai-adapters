import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Host from "effect/net/Host";
import * as NetAddress from "effect/net/NetAddress";

import { withoutOwnAddresses } from "../../src/net/ownAddress.ts";
import { isLinux } from "../platform.test-utils.ts";
import { policyOf } from "./sharedProxy.test-utils.ts";

const own = "127.0.0.1";

const kept = async (addresses: string, ...listed: readonly string[]) =>
  await Effect.runPromise(
    withoutOwnAddresses(
      policyOf(...listed),
      Host.hostPortFromStringUnsafe("example.org:443"),
      addresses
        .split(" ")
        .map((address) => NetAddress.ipFromStringUnsafe(address))
    ).pipe(
      Effect.match({
        onFailure: ({ _tag, reason }) => `${_tag}: ${reason}`,
        onSuccess: (found) => found.map(NetAddress.formatIp).join(" "),
      })
    )
  );

describe("the addresses of a host that the proxy may connect to", () => {
  it.each([own, `::ffff:${own}`, `240.0.0.1 ${own}`])(
    "are none when one of %s belongs to this computer",
    async (addresses) => {
      await expect(kept(addresses)).resolves.toBe(
        `Blocked: ${own} is an address of this computer`
      );
    }
  );

  it("are the listed ones of this computer, and the foreign ones, also behind NAT64, as they are", async () => {
    const addresses = `${own} ::ffff:${own} 240.0.0.1 64:ff9b::f000:1`;

    await expect(kept(addresses, own)).resolves.toBe(addresses);
  });

  it.skipIf(!isLinux)("leave out those that cannot be checked", async () => {
    await expect(kept("fe80::2 240.0.0.1 240.0.0.2")).resolves.toBe(
      "240.0.0.1 240.0.0.2"
    );

    await expect(kept("fe80::2 fe80::3")).resolves.toMatch(
      /^Refusal: Cannot connect to example\.org:443: .*EINVAL/u
    );
  });
});
