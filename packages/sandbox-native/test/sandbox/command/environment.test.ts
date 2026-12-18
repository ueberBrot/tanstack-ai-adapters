import { describe, expect, it } from "@effect/vitest";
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

const Names = Schema.Array(Schema.Literals(names));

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

  it.each([
    { direct: "", localBinding: false },
    { direct: "localhost,127.0.0.1,::1", localBinding: true },
  ])(
    "routes through the sandbox's proxy and no proxy variable of the host, with local binding $localBinding",
    ({ direct, localBinding }) => {
      const environment = environmentOf(
        Networks.Proxy({ localBinding, port: 4000 }),
        { defaults: [], denyEnv: [], given: [], host: names, passEnv: names }
      );

      expect(environment).toStrictEqual({
        ...variables(
          "host",
          names.filter((name) => !onlyFromSandbox.has(name))
        ),
        ...fromSandbox,
        ...proxyVariables(direct),
      });
    }
  );
});
