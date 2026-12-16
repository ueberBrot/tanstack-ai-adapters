import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as KeyFormat from "effect/crypto/KeyFormat";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import { WebCrypto } from "effect/crypto/WebCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import type * as Host from "effect/net/Host";
import * as Redacted from "effect/Redacted";

const loadTools = Effect.promise(async () => {
  const [asn1, pki] = await Promise.all([import("asn1js"), import("pkijs")]);

  return { asn1, pki };
});

type Tools = Effect.Success<typeof loadTools>;

const signing = { name: "ECDSA", namedCurve: "P-256" };

const commonName = "2.5.4.3";

const serverAuthentication = "1.3.6.1.5.5.7.3.1";

const keyUsage = { certificates: 0x04, signatures: 0x80 };

const authorityName = "TanStack AI sandbox proxy";

const pemOf = (der: ArrayBuffer) =>
  [
    "-----BEGIN CERTIFICATE-----",
    ...(Base64.encode(new Uint8Array(der)).match(/.{1,64}/gu) ?? []),
    "-----END CERTIFICATE-----",
    "",
  ].join("\n");

const newKeys = Effect.gen(function* generateKeys() {
  const signature = yield* Signature.Signature;

  const { privateKey, publicKey } = yield* signature.generateKeyPair(
    Signature.ecdsaP256
  );

  return {
    pem: yield* KeyFormat.encode(KeyFormat.pem(KeyFormat.pkcs8), privateKey),
    pkcs8: yield* KeyFormat.encode(KeyFormat.pkcs8, privateKey),
    spki: yield* KeyFormat.encode(KeyFormat.spki, publicKey),
  };
});

interface Issuer {
  readonly keyId: Uint8Array<ArrayBuffer>;
  readonly signingKey: CryptoKey;
}

interface Subject {
  readonly host?: Host.DomainName;
  readonly spki: Uint8Array;
}

const nameOf = ({ asn1, pki }: Tools, value: string) =>
  new pki.RelativeDistinguishedNames({
    typesAndValues: [
      new pki.AttributeTypeAndValue({
        type: commonName,
        value: new asn1.Utf8String({ value }),
      }),
    ],
  });

const usageOf = ({ asn1 }: Tools, usage: number) =>
  new asn1.BitString({ valueHex: Uint8Array.of(usage).buffer });

const extensionsOf = (tools: Tools, { keyId }: Issuer, { host }: Subject) => {
  const { asn1, pki } = tools;
  const keyIdentifier = new asn1.OctetString({ valueHex: keyId.buffer });

  const contents =
    host === undefined
      ? ([
          [
            "2.5.29.19",
            true,
            new pki.BasicConstraints({
              cA: true,
              pathLenConstraint: 0,
            }).toSchema(),
          ],
          ["2.5.29.15", true, usageOf(tools, keyUsage.certificates)],
          ["2.5.29.14", false, keyIdentifier],
        ] as const)
      : ([
          ["2.5.29.15", true, usageOf(tools, keyUsage.signatures)],
          [
            "2.5.29.37",
            false,
            new pki.ExtKeyUsage({
              keyPurposes: [serverAuthentication],
            }).toSchema(),
          ],
          [
            "2.5.29.17",
            false,
            new pki.GeneralNames({
              names: [new pki.GeneralName({ type: 2, value: host })],
            }).toSchema(),
          ],
          [
            "2.5.29.35",
            false,
            new pki.AuthorityKeyIdentifier({ keyIdentifier }).toSchema(),
          ],
        ] as const);

  return contents.map(
    ([extnID, critical, content]) =>
      new pki.Extension({ critical, extnID, extnValue: content.toBER(false) })
  );
};

const certify = Effect.fnUntraced(function* signCertificate(
  tools: Tools,
  issuer: Issuer,
  subject: Subject,
  days: number
) {
  const { asn1, pki } = tools;
  const random = yield* SecureRandom.SecureRandom;
  const now = yield* DateTime.now;

  const dateAfter = (more: number) =>
    new pki.Time({
      type: pki.TimeType.UTCTime,
      value: DateTime.toDate(DateTime.add(now, { days: more })),
    });

  const serial = yield* random.randomBytes(16);

  const certificate = new pki.Certificate({
    version: 2,
    serialNumber: new asn1.Integer({
      valueHex: Uint8Array.of(1, ...serial).buffer,
    }),
    issuer: nameOf(tools, authorityName),
    notAfter: dateAfter(days),
    notBefore: dateAfter(-1),
    subject: nameOf(tools, subject.host ?? authorityName),
    subjectPublicKeyInfo: pki.PublicKeyInfo.fromBER(subject.spki),
    extensions: extensionsOf(tools, issuer, subject),
  });

  yield* Effect.promise(async () => {
    await certificate.sign(issuer.signingKey, "SHA-256");
  });

  return pemOf(certificate.toSchema(true).toBER(false));
});

const makeRoot = Effect.gen(function* makeRootCertificate() {
  const { subtle } = yield* WebCrypto;
  const random = yield* SecureRandom.SecureRandom;
  const tools = yield* loadTools;
  const { pkcs8, spki } = yield* newKeys;

  const issuer = {
    keyId: Uint8Array.from(yield* random.randomBytes(20)),
    signingKey: yield* Effect.promise(
      async () =>
        await subtle.importKey(
          "pkcs8",
          Uint8Array.from(pkcs8),
          signing,
          false,
          ["sign"]
        )
    ),
  } satisfies Issuer;

  return {
    certificate: yield* certify(tools, issuer, { spki }, 3650),
    issuer,
    tools,
  };
});

const crypto = Signature.layerWebCrypto.pipe(
  Layer.provideMerge(SecureRandom.layerWebCrypto)
);

const makeAuthority = Effect.gen(function* startAuthority() {
  const root = yield* Effect.cached(
    makeRoot.pipe(Effect.provide(crypto), Effect.orDie)
  );

  const identities = yield* Cache.make({
    capacity: 1000,
    lookup: Effect.fnUntraced(
      function* certifyHost(host: Host.DomainName) {
        const { issuer, tools } = yield* root;
        const { pem, spki } = yield* newKeys;

        return {
          cert: yield* certify(tools, issuer, { host, spki }, 30),
          key: Redacted.make(pem),
        };
      },
      Effect.provide(crypto),
      Effect.orDie
    ),
    timeToLive: "1 day",
  });

  return {
    certificate: root.pipe(Effect.map(({ certificate }) => certificate)),
    identityOf: (host) => Cache.get(identities, host),
  } satisfies Authority["Service"];
});

export class Authority extends Context.Service<
  Authority,
  {
    readonly certificate: Effect.Effect<string>;
    readonly identityOf: (host: Host.DomainName) => Effect.Effect<{
      readonly cert: string;
      readonly key: Redacted.Redacted;
    }>;
  }
>()("@ueberbrot/tanstack-ai-sandbox-native/net/Authority") {
  static readonly layer = Layer.effect(Authority, makeAuthority);
}
