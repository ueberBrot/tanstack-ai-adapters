import type { Network } from "./profile.ts";

/** What a command's environment is built from. */
export interface EnvironmentInput {
  readonly host: Readonly<Record<string, string>>;
  readonly passEnv: readonly string[];
  readonly denyEnv: readonly string[];
  readonly given: Readonly<Record<string, string>>;
  readonly network: Network;
  readonly tempDirectory: string;
  readonly homeDirectory: string;
}

export const keptHostVariables = ["PATH", "LANG", "LC_ALL"];

const proxyVariables = (network: Network) => {
  if (network._tag === "Offline") {
    return {};
  }

  const proxy = `http://127.0.0.1:${network.port}`;

  return {
    HTTPS_PROXY: proxy,
    HTTP_PROXY: proxy,
    NODE_USE_ENV_PROXY: "1",
    NO_PROXY: "",
    http_proxy: proxy,
    https_proxy: proxy,
    no_proxy: "",
  };
};

/**
 * Builds the environment of one command: the passed host variables and the
 * given ones without any denied name, then the home, temp and proxy
 * variables, which nothing replaces. Claude Code takes its temp folder from
 * `CLAUDE_CODE_TMPDIR`, not `TMPDIR`.
 *
 * @param input - The sources, the network, the home and the temp folder.
 * @returns The complete environment.
 */
export const commandEnvironment = ({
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
    ...Object.fromEntries(
      [
        ...Object.entries(host).filter(([name]) => passed.has(name)),
        ...Object.entries(given),
      ].filter(([name]) => !denied.has(name))
    ),
    ...proxyVariables(network),
    CLAUDE_CODE_TMPDIR: tempDirectory,
    HOME: homeDirectory,
    TEMP: tempDirectory,
    TMP: tempDirectory,
    TMPDIR: tempDirectory,
  } satisfies Record<string, string>;
};
