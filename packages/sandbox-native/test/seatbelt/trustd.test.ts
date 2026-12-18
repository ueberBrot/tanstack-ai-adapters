import { beforeAll, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { seatbeltSandbox } from "../../src/Seatbelt.ts";
import type { SeatbeltSandboxOptions } from "../../src/Seatbelt.ts";
import { plainHttpUrl, startUpstream } from "../sandbox.test-utils.ts";

type Upstream = Effect.Success<ReturnType<typeof startUpstream>>;

const newKey =
  "openssl req -nodes -newkey ec -pkeyopt ec_paramgen_curve:prime256v1";

const checkCertificateThatNames = (url: string) =>
  [
    'cd "$TMPDIR"',
    `${newKey} -x509 -keyout root.key -out root.pem -subj "/CN=root $$" -days 2`,
    `${newKey} -keyout issuer.key -out issuer.csr -subj "/CN=issuer $$"`,
    "echo basicConstraints=critical,CA:TRUE > issuer.ext",
    "openssl x509 -req -in issuer.csr -CA root.pem -CAkey root.key -CAcreateserial -extfile issuer.ext -days 2 -out issuer.pem",
    `${newKey} -keyout leaf.key -out leaf.csr -subj /CN=leaf.test`,
    `printf 'subjectAltName=DNS:leaf.test\\nauthorityInfoAccess=caIssuers;URI:%s\\n' '${url}' > leaf.ext`,
    "openssl x509 -req -in leaf.csr -CA issuer.pem -CAkey issuer.key -CAcreateserial -extfile leaf.ext -days 2 -out leaf.pem",
    "echo made",
    "/usr/bin/security verify-cert -c leaf.pem -r root.pem -n leaf.test -p ssl 2>&1",
  ].join(" && ");

describe.skipIf(process.platform !== "darwin")(
  "trustd, which fetches the URLs in a certificate outside the sandbox",
  () => {
    let upstream: Upstream;

    beforeAll(
      Effect.fnUntraced(function* setUp() {
        upstream = yield* startUpstream("127.0.0.1", "");
      })
    );

    const verified = async (
      options: SeatbeltSandboxOptions,
      network: "allow" | "deny"
    ) => {
      const box = await seatbeltSandbox(options).create({
        policy: { capabilities: { network } },
      });

      try {
        const { stdout } = await box.process.exec(
          checkCertificateThatNames(
            plainHttpUrl(`127.0.0.1:${upstream.port}`, "/secret")
          )
        );

        return stdout;
      } finally {
        await box.destroy();
      }
    };

    it.live.each([
      { name: "by default", network: "allow", options: {} },
      {
        name: "with trustd in a sandbox without network",
        network: "deny",
        options: { trustd: true },
      },
    ] as const)(
      "neither checks a certificate for a command nor fetches for it $name",
      Effect.fnUntraced(function* neitherChecksNorFetches({
        network,
        options,
      }) {
        const before = yield* upstream.seen;

        expect(
          yield* Effect.promise(async () => await verified(options, network))
        ).toContain("made\nCert Verify Result: No error.");

        expect(yield* upstream.seen).toBe(before);
      })
    );

    it("checks a certificate for a command with the option trustd", async () => {
      await expect(verified({ trustd: true }, "allow")).resolves.toContain(
        "CSSMERR_TP_NOT_TRUSTED"
      );
    });

    it.each([
      { file: "/etc/ssl/cert.pem", name: "by default", network: "allow" },
      {
        env: { SSL_CERT_FILE: "/own.pem" },
        file: "/own.pem",
        name: "with a file in the sandbox's env",
        network: "allow",
      },
      {
        file: "",
        name: "with the variable on the deny list",
        network: "allow",
        options: { scrubEnv: ["SSL_CERT_FILE"] },
      },
      {
        file: "",
        name: "with trustd",
        network: "allow",
        options: { trustd: true },
      },
      {
        file: "/etc/ssl/cert.pem",
        name: "with trustd in a sandbox without network",
        network: "deny",
        options: { trustd: true },
      },
    ] as const)(
      "names '$file' as the root certificates $name",
      async ({ env = {}, file, network, options = {} }) => {
        const box = await seatbeltSandbox(options).create({
          policy: { capabilities: { network } },
          env,
        });

        try {
          await expect(
            box.process.exec('printf %s "$SSL_CERT_FILE"')
          ).resolves.toMatchObject({ stdout: file });
        } finally {
          await box.destroy();
        }
      }
    );
  }
);
