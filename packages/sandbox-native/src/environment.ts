/** What a command's environment is built from. */
export interface EnvironmentInput {
  readonly host: Readonly<Record<string, string>>;
  readonly passEnv: readonly string[];
  readonly denyEnv: readonly string[];
  readonly given: Readonly<Record<string, string>>;
  readonly proxyPort: number;
  readonly tempDirectory: string;
}

export const keptHostVariables = ["PATH", "HOME", "LANG", "LC_ALL"];

/**
 * Builds the environment of one command: the passed host variables and the
 * given ones without any denied name, then the temp and proxy variables,
 * which nothing replaces. Claude Code takes its temp folder from
 * `CLAUDE_CODE_TMPDIR`, not `TMPDIR`.
 *
 * @param input - The sources, the proxy port and the temp folder.
 * @returns The complete environment.
 */
export const commandEnvironment = ({
  denyEnv,
  given,
  host,
  passEnv,
  proxyPort,
  tempDirectory,
}: EnvironmentInput) => {
  const denied = new Set(denyEnv);
  const passed = new Set([...keptHostVariables, ...passEnv]);
  const proxy = `http://127.0.0.1:${proxyPort}`;

  return {
    ...Object.fromEntries(
      [
        ...Object.entries(host).filter(([name]) => passed.has(name)),
        ...Object.entries(given),
      ].filter(([name]) => !denied.has(name))
    ),
    CLAUDE_CODE_TMPDIR: tempDirectory,
    HTTPS_PROXY: proxy,
    HTTP_PROXY: proxy,
    NODE_USE_ENV_PROXY: "1",
    NO_PROXY: "",
    TEMP: tempDirectory,
    TMP: tempDirectory,
    TMPDIR: tempDirectory,
    http_proxy: proxy,
    https_proxy: proxy,
    no_proxy: "",
  } satisfies Record<string, string>;
};
