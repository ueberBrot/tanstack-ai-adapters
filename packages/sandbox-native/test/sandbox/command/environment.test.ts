import { describe, it } from "@effect/vitest";
import * as Equal from "effect/Equal";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";

import { Networks } from "../../../src/platform/network.ts";
import { commandEnvironment } from "../../../src/sandbox/environment.ts";

const names = [
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "USER",
  "GITHUB_TOKEN",
  "HTTP_PROXY",
  "http_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
  "NODE_USE_ENV_PROXY",
  "MY_HTTP_PROXY",
  "HTTP_PROXY_LOG",
  "TMPDIR",
  "TMP",
  "TEMP",
  "CLAUDE_CODE_TMPDIR",
  "XDG_RUNTIME_DIR",
  "SSL_CERT_FILE",
] as const;

const Names: Schema.Schema<readonly string[]> = Schema.Array(
  Schema.Literals(names)
);

const Input = Schema.Struct({
  defaults: Names,
  denyEnv: Names,
  given: Names,
  host: Names,
  passEnv: Names,
});

const variables = (from: string, set: readonly string[]) =>
  Record.fromEntries(set.map((name) => [name, `${from} ${name}`]));

const fromSandbox = {
  CLAUDE_CODE_TMPDIR: "/temp",
  HOME: "/home",
  TEMP: "/temp",
  TMP: "/temp",
  TMPDIR: "/temp",
  XDG_RUNTIME_DIR: "/temp",
};

const proxy = "http://127.0.0.1:4000";

const proxyVariables = (direct: string) => ({
  HTTPS_PROXY: proxy,
  HTTP_PROXY: proxy,
  NODE_USE_ENV_PROXY: "1",
  NO_PROXY: direct,
  http_proxy: proxy,
  https_proxy: proxy,
  no_proxy: direct,
});

const onlyFromSandbox = new Set<string>([
  ...Record.keys(fromSandbox),
  ...Record.keys(proxyVariables("")),
  "ALL_PROXY",
  "all_proxy",
]);

const environmentOf = (
  network: Parameters<typeof commandEnvironment>[0]["network"],
  { defaults, denyEnv, given, host, passEnv }: typeof Input.Type
) =>
  commandEnvironment({
    defaults: variables("default", defaults),
    given: variables("given", given),
    homeDirectory: "/home",
    host: variables("host", host),
    tempDirectory: "/temp",
    denyEnv,
    network,
    passEnv,
  });

describe("a command's environment", () => {
  it.prop(
    "holds the given variables, the host's kept and passed ones, the defaults for the others, no denied one, and no proxy, home or temp folder but the sandbox's",
    [Input],
    ([input]) => {
      const environment = environmentOf(Networks.Offline(), input);

      const allowed = (name: string) =>
        !onlyFromSandbox.has(name) &&
        !input.denyEnv.some((denied) => denied === name);

      const passed = new Set(["PATH", "LANG", "LC_ALL", ...input.passEnv]);

      return Equal.equals(environment, {
        ...variables("default", input.defaults.filter(allowed)),
        ...variables(
          "host",
          input.host.filter((name) => allowed(name) && passed.has(name))
        ),
        ...variables("given", input.given.filter(allowed)),
        ...fromSandbox,
      });
    }
  );

  it.prop(
    "ignores proxy overrides in any letter case without removing similarly named variables",
    [
      Schema.Array(Schema.Boolean).check(
        Schema.isMinLength("NODE_USE_ENV_PROXY".length)
      ),
    ],
    ([lower]) => {
      const mixed = [
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "NODE_USE_ENV_PROXY",
      ].map((name) =>
        name.replaceAll(/[A-Z]/gu, (letter: string, i: number) =>
          lower[i] === true ? letter.toLowerCase() : letter
        )
      );

      const host = [...names, ...mixed];

      const input = {
        defaults: mixed,
        denyEnv: [],
        given: mixed,
        passEnv: host,
        host,
      };

      const kept = {
        ...variables(
          "host",
          names.filter((name) => !onlyFromSandbox.has(name))
        ),
        ...fromSandbox,
      };

      return [
        { network: Networks.Offline(), expected: kept },
        {
          network: Networks.Proxy({
            localBinding: false,
            port: 4000,
            publishedPorts: [],
          }),
          expected: { ...kept, ...proxyVariables("") },
        },
        {
          network: Networks.Proxy({
            localBinding: true,
            port: 4000,
            publishedPorts: [],
          }),
          expected: { ...kept, ...proxyVariables("localhost,127.0.0.1,::1") },
        },
      ].every(({ network, expected }) =>
        Equal.equals(environmentOf(network, input), expected)
      );
    }
  );
});
