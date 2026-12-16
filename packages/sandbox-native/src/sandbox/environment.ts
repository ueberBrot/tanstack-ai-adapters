import { pipe } from "effect/Function";
import * as Option from "effect/Option";
import * as Record from "effect/Record";

import type { Network } from "../platform/rules.ts";

export interface EnvironmentInput {
  readonly host: Readonly<Record<string, string>>;
  readonly passEnv: readonly string[];
  readonly denyEnv: readonly string[];
  readonly given: Readonly<Record<string, string>>;
  readonly network: Network;
  readonly tempDirectory: string;
  readonly trustFile: Option.Option<string>;
  readonly homeDirectory: string;
}

export const keptHostVariables = ["PATH", "LANG", "LC_ALL"];

const isProxyVariable = (name: string) =>
  /^(?:all|https?|no)_proxy$|^NODE_USE_ENV_PROXY$/iu.test(name);

const proxyVariables = (network: Network) => {
  if (network._tag === "Offline") {
    return {};
  }

  const proxy = `http://127.0.0.1:${network.port}`;
  const direct = network.localBinding ? "localhost,127.0.0.1,::1" : "";

  return {
    HTTPS_PROXY: proxy,
    HTTP_PROXY: proxy,
    NODE_USE_ENV_PROXY: "1",
    NO_PROXY: direct,
    http_proxy: proxy,
    https_proxy: proxy,
    no_proxy: direct,
  };
};

const trustVariables = (file: string) => ({
  CURL_CA_BUNDLE: file,
  GIT_SSL_CAINFO: file,
  NODE_EXTRA_CA_CERTS: file,
  REQUESTS_CA_BUNDLE: file,
  SSL_CERT_FILE: file,
});

export const commandEnvironment = ({
  denyEnv,
  given,
  homeDirectory,
  host,
  network,
  passEnv,
  tempDirectory,
  trustFile,
}: EnvironmentInput) => {
  const denied = new Set(denyEnv);
  const passed = new Set([...keptHostVariables, ...passEnv]);

  return {
    ...pipe(
      {
        ...pipe(
          host,
          Record.filter((_value, name) => passed.has(name))
        ),
        ...given,
      },
      Record.filter(
        (_value, name) => !denied.has(name) && !isProxyVariable(name)
      )
    ),
    ...proxyVariables(network),
    ...Option.match(trustFile, {
      onNone: () => ({}),
      onSome: trustVariables,
    }),
    CLAUDE_CODE_TMPDIR: tempDirectory,
    HOME: homeDirectory,
    TEMP: tempDirectory,
    TMP: tempDirectory,
    TMPDIR: tempDirectory,
    XDG_RUNTIME_DIR: tempDirectory,
  } satisfies Record<string, string>;
};
