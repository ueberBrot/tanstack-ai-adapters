import { describe, expect, it } from "@effect/vitest";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";

import { commandEnvironment } from "../../src/sandbox/environment.ts";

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
] as const;

const Names = Schema.Array(Schema.Literals(names));

const Input = Schema.Struct({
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
  { denyEnv, given, host, passEnv }: typeof Input.Type
) =>
  commandEnvironment({
    given: variables("given", given),
    homeDirectory: "/home",
    host: variables("host", host),
    tempDirectory: "/temp",
    trustFile: Option.none(),
    denyEnv,
    network,
    passEnv,
  });

describe("a command's environment", () => {
  it.prop(
    "holds the given variables, the host's kept and passed ones, no denied one, and no proxy, home or temp folder but the sandbox's",
    [Input],
    ([input]) => {
      const environment = environmentOf({ _tag: "Offline" }, input);

      const allowed = (name: string) =>
        !onlyFromSandbox.has(name) &&
        !input.denyEnv.some((denied) => denied === name);

      const passed = new Set(["PATH", "LANG", "LC_ALL", ...input.passEnv]);

      return Equal.equals(environment, {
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
        { localBinding, _tag: "Proxy", port: 4000 },
        { denyEnv: [], given: [], host: names, passEnv: names }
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

  it("names the file with the trusted certificates in every variable that a common client reads, over the host's and a given value", () => {
    const trusting = [
      "CURL_CA_BUNDLE",
      "GIT_SSL_CAINFO",
      "NODE_EXTRA_CA_CERTS",
      "REQUESTS_CA_BUNDLE",
      "SSL_CERT_FILE",
    ];

    const environment = commandEnvironment({
      denyEnv: [],
      given: variables("given", trusting),
      homeDirectory: "/home",
      host: variables("host", trusting),
      network: { _tag: "Offline" },
      passEnv: trusting,
      tempDirectory: "/temp",
      trustFile: Option.some("/trust.pem"),
    });

    expect(environment).toStrictEqual({
      ...fromSandbox,
      ...Record.fromEntries(trusting.map((name) => [name, "/trust.pem"])),
    });
  });
});
