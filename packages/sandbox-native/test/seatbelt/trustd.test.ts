import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";

import { seatbeltSandbox } from "../../src/Seatbelt.ts";
import { plainHttpUrl, startUpstream } from "../sandbox.test-utils.ts";

type Upstream = Awaited<ReturnType<typeof startUpstream>>;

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
    "/usr/bin/security verify-cert -c leaf.pem -r root.pem -n leaf.test -p ssl",
  ].join(" && ");

describe.skipIf(process.platform !== "darwin")(
  "trustd, which fetches the URLs in a certificate outside the sandbox",
  () => {
    let upstream: Upstream;

    beforeAll(async () => {
      upstream = await startUpstream("127.0.0.1", "");
    });

    afterAll(async () => {
      await upstream.close();
    });

    it.each([
      { fetched: 0, name: "by default", network: "allow", options: {} },
      {
        fetched: 1,
        name: "with trustd",
        network: "allow",
        options: { trustd: true },
      },
      {
        fetched: 0,
        name: "with trustd in a sandbox without network",
        network: "deny",
        options: { trustd: true },
      },
    ] as const)(
      "gets $fetched requests out of a command $name",
      async ({ fetched, network, options }) => {
        const before = upstream.seen();

        const box = await seatbeltSandbox(options).create({
          policy: { capabilities: { network } },
        });

        try {
          const { stdout } = await box.process.exec(
            checkCertificateThatNames(
              plainHttpUrl(`127.0.0.1:${upstream.port}`, "/secret")
            )
          );

          expect(stdout).toMatch(/^made\n/u);
          expect(upstream.seen() - before).toBe(fetched);
        } finally {
          await box.destroy();
        }
      }
    );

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
