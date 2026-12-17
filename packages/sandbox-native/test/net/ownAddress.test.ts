import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Host from "effect/net/Host";
import * as NetAddress from "effect/net/NetAddress";

import { withoutOwnAddresses } from "../../src/net/ownAddress.ts";
import { policyOf } from "./sharedProxy.test-utils.ts";

const own = "127.0.0.1";
const mapped = `::ffff:${own}`;

const kept = async (
  addresses: readonly string[],
  {
    listed = [],
    port = 443,
  }: { listed?: readonly string[]; port?: number } = {}
) =>
  await Effect.runPromise(
    withoutOwnAddresses(
      policyOf(...listed),
      Host.hostPortFromStringUnsafe(`example.org:${port}`),
      addresses.map((address) => NetAddress.ipFromStringUnsafe(address))
    ).pipe(
      Effect.match({
        onFailure: ({ _tag, reason }) => `${_tag}: ${reason}`,
        onSuccess: (found) => found.map(NetAddress.formatIp).join(" "),
      })
    )
  );

describe("the addresses of a host that the proxy may connect to", () => {
  it.each([[[own]], [[mapped]]])(
    "are none when %j belongs to this computer",
    async (addresses) => {
      await expect(kept(addresses)).resolves.toBe(
        `Blocked: ${own} is an address of this computer`
      );
    }
  );

  it("are the listed ones, also of this computer, without one that cannot be checked", async () => {
    await expect(
      kept(["::1", own, mapped], { listed: [own], port: 0 })
    ).resolves.toBe(`${own} ${mapped}`);
  });

  it("are none when no address can be checked", async () => {
    await expect(kept([own], { port: 0 })).resolves.toBe(
      "Refusal: Cannot connect to example.org:0: none of its addresses is reachable"
    );
  });
});
