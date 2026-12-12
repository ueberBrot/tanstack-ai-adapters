import { describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { commandEnvironment } from "../../src/environment.ts";

const Name = Schema.Literals([
  "PATH",
  "HOME",
  "LANG",
  "USER",
  "ANTHROPIC_API_KEY",
  "GITHUB_TOKEN",
  "HTTP_PROXY",
  "TMPDIR",
  "EDITOR",
]);

const Variables = Schema.Record(Name, Schema.String);

const Names = Schema.Array(Name);

const Port = Schema.Int.check(
  Schema.isBetween({ maximum: 65_535, minimum: 1 })
);

const Input = Schema.Struct({
  denyEnv: Names,
  given: Variables,
  host: Variables,
  passEnv: Names,
  proxyPort: Port,
});

const withNetwork = ({ proxyPort, ...rest }: typeof Input.Type) => ({
  ...rest,
  homeDirectory,
  network: { _tag: "Proxy", port: proxyPort } as const,
  tempDirectory,
});

const tempDirectory = "/sandbox-temp";

const homeDirectory = "/sandbox-home";

const proxyNames = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "http_proxy",
  "https_proxy",
] as const;

describe("a command's environment", () => {
  it.prop(
    "has no proxy variable when the sandbox has no network",
    [Input],
    ([input]) => {
      const environment = commandEnvironment({
        ...withNetwork(input),
        network: { _tag: "Offline" },
      });

      return [...proxyNames, "NODE_USE_ENV_PROXY", "NO_PROXY"].every(
        (name) => !Object.hasOwn(environment, name) || name === "HTTP_PROXY"
      );
    }
  );

  it.prop(
    "never holds a denied name, unless the sandbox sets it itself",
    [Input],
    ([input]) => {
      const environment = commandEnvironment(withNetwork(input));

      return input.denyEnv.every(
        (name) =>
          !Object.hasOwn(environment, name) ||
          name === "HTTP_PROXY" ||
          name === "HOME" ||
          name === "TMPDIR"
      );
    }
  );

  it.prop(
    "always routes through this sandbox's proxy, home and temp folder",
    [Input],
    ([input]) => {
      const environment = commandEnvironment(withNetwork(input));
      const proxy = `http://127.0.0.1:${input.proxyPort}`;

      const {
        CLAUDE_CODE_TMPDIR,
        HOME,
        NODE_USE_ENV_PROXY,
        NO_PROXY,
        TMPDIR,
        XDG_RUNTIME_DIR,
        no_proxy,
      } = environment;

      return (
        proxyNames.every((name) => environment[name] === proxy) &&
        [
          NODE_USE_ENV_PROXY,
          NO_PROXY,
          TMPDIR,
          CLAUDE_CODE_TMPDIR,
          XDG_RUNTIME_DIR,
          HOME,
          no_proxy,
        ].join(",") ===
          `1,,${tempDirectory},${tempDirectory},${tempDirectory},${homeDirectory},`
      );
    }
  );

  it.prop(
    "takes a host variable only when it is kept or passed",
    [Input],
    ([input]) => {
      const environment = commandEnvironment(withNetwork(input));
      const passed = new Set(["PATH", "LANG", ...input.passEnv]);

      const overridden = new Set(["HOME", "HTTP_PROXY", "TMPDIR"]);
      const environmentValues = new Map(Object.entries(environment));

      return Object.entries(input.host).every(([name, value]) => {
        const fromHost =
          passed.has(name) &&
          !input.denyEnv.some((denied) => denied === name) &&
          !Object.hasOwn(input.given, name);

        return (
          !fromHost ||
          overridden.has(name) ||
          environmentValues.get(name) === value
        );
      });
    }
  );

  it.prop(
    "leaves out a host variable that is neither kept nor passed",
    [Input],
    ([input]) => {
      const environment = commandEnvironment({
        ...withNetwork(input),
        given: {},
        passEnv: [],
      });

      return ["USER", "ANTHROPIC_API_KEY", "GITHUB_TOKEN", "EDITOR"].every(
        (name) => !Object.hasOwn(environment, name)
      );
    }
  );
});
