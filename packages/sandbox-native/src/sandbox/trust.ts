import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

const systemBundles = [
  "/etc/ssl/certs/ca-certificates.crt",
  "/etc/pki/tls/certs/ca-bundle.crt",
  "/etc/ssl/ca-bundle.pem",
  "/etc/ssl/cert.pem",
];

export const writeTrustFile = Effect.fnUntraced(function* trustAuthority(
  root: string,
  certificate: string
) {
  const fs = yield* FileSystem.FileSystem;

  const system = yield* Effect.firstSuccessOf(
    systemBundles.map((bundle) => fs.readFileString(bundle))
  ).pipe(Effect.orElseSucceed(() => ""));

  const file = yield* fs.makeTempFileScoped({
    directory: root,
    prefix: "trust-",
    suffix: ".pem",
  });

  yield* fs.writeFileString(file, `${certificate}${system}`);

  return file;
});
