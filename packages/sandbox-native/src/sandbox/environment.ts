import { pipe } from "effect/Function";
import * as Record from "effect/Record";

import { Networks } from "../platform/network.ts";
import type { Network } from "../platform/network.ts";

export interface EnvironmentInput {
  readonly defaults: Readonly<Record<string, string>>;
  readonly host: Readonly<Record<string, string>>;
  readonly passEnv: readonly string[];
  readonly denyEnv: readonly string[];
  readonly given: Readonly<Record<string, string>>;
  readonly network: Network;
  readonly tempDirectory: string;
  readonly homeDirectory: string;
}

export const keptHostVariables = ["PATH", "LANG", "LC_ALL"];

const isProxyVariable = (name: string) =>
  /^(?:all|https?|no)_proxy$|^NODE_USE_ENV_PROXY$/iu.test(name);

const proxyVariables = (network: Network) => {
  if (Networks.$is("Offline")(network)) {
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

export const commandEnvironment = ({
  defaults,
  denyEnv,
  given,
  homeDirectory,
  host,
  network,
  passEnv,
  tempDirectory,
}: EnvironmentInput) => {
  const denied = new Set(denyEnv);
  const passed = new Set([...keptHostVariables, ...passEnv]);

  return {
    ...pipe(
      {
        ...defaults,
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
    CLAUDE_CODE_TMPDIR: tempDirectory,
    HOME: homeDirectory,
    TEMP: tempDirectory,
    TMP: tempDirectory,
    TMPDIR: tempDirectory,
    XDG_RUNTIME_DIR: tempDirectory,
  } satisfies Record<string, string>;
};
