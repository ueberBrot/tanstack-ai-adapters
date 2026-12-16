import type { SandboxHandle } from "@tanstack/ai-sandbox";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { nativeSandbox } from "../platform.test-utils.ts";
import { onHost, plainHttpUrl } from "../sandbox.test-utils.ts";

const { httpPort, httpsPort } = Effect.runSync(
  Config.all({
    httpPort: Config.Number("HTTP_PORT"),
    httpsPort: Config.Number("HTTPS_PORT"),
  })
);

const network = { allow: ["localhost", "127.0.0.1", "::1"] };

const masking = nativeSandbox({
  removeOnDestroy: false,
  secrets: { mask: { K1_SECRET: ["localhost"] } },
  network,
});

const denying = nativeSandbox({
  secrets: { deny: { env: ["K1_SECRET"] } },
  network,
});

const run = async (box: SandboxHandle, command: string, env = {}) => {
  const { exitCode, stderr, stdout } = await box.process.exec(command, { env });

  return exitCode === 0 ? stdout : `exit code ${exitCode}: ${stderr}`;
};

const secretIn = async (box: SandboxHandle, env = {}) =>
  await run(box, 'printf %s "$K1_SECRET"', env);

const curl = (header: string, url: string, flags = "") =>
  `curl -sS --max-time 10 ${flags} -H '${header}' '${url}'`;

const fileExists = async (file: string) =>
  await onHost(
    FileSystem.FileSystem.pipe(Effect.flatMap((fs) => fs.exists(file)))
  );

const listed = `https://localhost:${httpsPort}`;
const unlisted = `https://127.0.0.1:${httpsPort}`;

const fetchInNode = `node -e 'fetch("${listed}/node", { headers: { "x-api-key": process.env.K1_SECRET } }).then((r) => r.text()).then((t) => process.stdout.write(t))'`;

const masked = await masking.create({});

const denied = await denying.create({});

const placeholder = await secretIn(masked);

const deniedValue = await secretIn(denied);

const bearer = `Authorization: Bearer ${placeholder}`;

const trustFile = await run(masked, 'printf %s "$SSL_CERT_FILE"');

const trusted = await run(
  masked,
  'grep -c "BEGIN CERTIFICATE" "$SSL_CERT_FILE"'
);

const answers = [
  await run(masked, curl(bearer, `${listed}/curl`)),
  await run(masked, fetchInNode),
  await run(
    masked,
    curl(`Accept: ${placeholder}`, `${listed}/search?q=${placeholder}`)
  ),
  await run(masked, curl(bearer, `${unlisted}/unlisted`, "-k")),
  await run(denied, curl(bearer, `${listed}/denied`, "-k")),
  await run(
    masked,
    curl(bearer, plainHttpUrl(`localhost:${httpPort}`, "/plain"))
  ),
];

const given = await secretIn(masked, { K1_SECRET: "given-value" });

const trustWrite = await masked.process.exec(
  'echo changed >> "$SSL_CERT_FILE" || rm -f "$SSL_CERT_FILE"'
);

const trustKept = await fileExists(trustFile);

await masked.destroy();

const trustLeft = await fileExists(trustFile);

const resumed = await masking.resume({ id: masked.id });

if (resumed === null) {
  throw new Error("the sandbox did not resume");
}

const placeholderAfterResume = await secretIn(resumed);

answers.push(
  await run(
    resumed,
    curl(`Authorization: Bearer ${placeholderAfterResume}`, `${listed}/resumed`)
  )
);

await resumed.destroy();

await denied.destroy();

await Effect.runPromise(
  Console.log(
    JSON.stringify({
      trust: {
        certificates: Number(trusted),
        exitCode: trustWrite.exitCode,
        kept: trustKept,
        left: trustLeft,
      },
      answers,
      deniedValue,
      given,
      placeholder,
      placeholderAfterResume,
    })
  )
);
