import { describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Host from "effect/net/Host";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as UserDirectories from "effect/persistence/UserDirectories";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { HostPattern } from "../../src/net/policy/policy.ts";
import { relayPort } from "../../src/net/reservedPorts.ts";
import { expandPaths } from "../../src/platform/options.ts";
import { isLinux, native, nativeSandbox } from "../platform.test-utils.ts";
import type { NativeSandboxOptions } from "../platform.test-utils.ts";

const { Exact, Subdomains } = Data.taggedEnum<HostPattern>();

const EnvName = Schema.String.check(
  Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]{0,12}$/u)
);

const Segment = Schema.String.check(
  Schema.isPattern(/^[a-z0-9._-]{1,8}$/u),
  Schema.makeFilter((name) => name !== "." && name !== "..")
);

const Segments = Schema.Array(Segment).check(Schema.isMinLength(1));

const BadEnvName = Schema.String.check(
  Schema.isPattern(/^(?:[0-9][A-Z]*|[A-Z]*[-= .][A-Z]*)$/u)
);

const documentedDenyFiles = [
  "~/.ssh",
  "~/.aws",
  "~/.azure",
  "~/.config/gcloud",
  "~/.config/gh",
  "~/.docker",
  "~/.git-credentials",
  "~/.gnupg",
  "~/.kube",
  "~/.netrc",
];

const decoded = (options: NativeSandboxOptions) =>
  Result.getOrThrow(native.decodeOptions(options));

const refusalOf = (options: NativeSandboxOptions) =>
  Result.match(native.decodeOptions(options), {
    onFailure: ({ message }) => message,
    onSuccess: () => "accepted",
  });

const expandedIn = (home: string, options: NativeSandboxOptions) =>
  expandPaths(decoded(options)).pipe(
    Effect.provide([UserDirectories.layer, Path.layer]),
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromEnv({ env: { HOME: home } })
    )
  );

const unset = (...names: readonly string[]) =>
  Object.fromEntries(names.map((name) => [name, undefined]));

describe("nativeSandbox() options", () => {
  it.prop(
    "keeps the environment names as given",
    [Schema.Array(EnvName), Schema.Array(EnvName)],
    ([passEnv, deny]) => {
      const config = decoded({ passEnv, secrets: { deny: { env: deny } } });

      return (
        config.passEnv.join(",") === passEnv.join(",") &&
        config.denyEnv.join(",") === deny.join(",")
      );
    }
  );

  it.prop(
    "denies the scrubEnv names like secrets.deny.env",
    [Schema.Array(EnvName), Schema.Array(EnvName)],
    ([scrubEnv, deny]) => {
      const config = decoded({ scrubEnv, secrets: { deny: { env: deny } } });

      return config.denyEnv.join(",") === [...deny, ...scrubEnv].join(",");
    }
  );

  it("takes an option that is undefined as one that is not set", () => {
    expect(
      [
        unset(
          "baseDir",
          "dir",
          "filesystem",
          "fork",
          "logger",
          "network",
          "passEnv",
          "publishPorts",
          "removeOnDestroy",
          "scrubEnv",
          "secrets",
          "snapshots",
          ...(isLinux ? [] : ["keychain", "trustd"])
        ),
        {
          filesystem: unset("allowWrite", "denyWrite"),
          network: unset(
            "allow",
            "allowLocalBinding",
            "onBlocked",
            "reportBlocked"
          ),
          secrets: { deny: unset("env", "files") },
        },
        { secrets: unset("deny") },
      ].map((options) => decoded(options))
    ).toStrictEqual([decoded({}), decoded({}), decoded({})]);
  });

  it("removes the workspace on destroy() by default only when dir is not set", () => {
    expect(
      [
        decoded({}),
        decoded({ dir: "/work" }),
        decoded({ removeOnDestroy: false }),
        decoded({ dir: "/work", removeOnDestroy: true }),
      ].map(({ removeOnDestroy }) => removeOnDestroy)
    ).toStrictEqual([true, false, false, true]);
  });

  it.prop(
    "always denies the default secret files and, without keychain on macOS, the Keychains folder, and adds the caller's",
    [Schema.Array(Segments), Schema.Boolean],
    ([files, keychain]) => {
      const paths = files.map((segments) => `~/${segments.join("/")}`);

      const secrets = { deny: { files: paths } };

      const config = decoded(
        keychain && !isLinux ? { keychain, secrets } : { secrets }
      );

      return (
        config.keychain === (keychain && !isLinux) &&
        config.denyFiles.join("\n") ===
          [
            ...documentedDenyFiles,
            ...(keychain || isLinux ? [] : ["~/Library/Keychains"]),
            ...paths,
          ].join("\n")
      );
    }
  );

  it.effect.prop(
    "expands ~/ to the home folder and leaves absolute paths alone",
    [Segments, Segments],
    ([home, segments]) =>
      Effect.gen(function* expandsHome() {
        const homeFolder = `/${home.join("/")}`;
        const relative = segments.join("/");

        const config = yield* expandedIn(homeFolder, {
          filesystem: { allowWrite: [`~/${relative}`, `/${relative}`] },
          baseDir: `~/${relative}`,
          dir: `~/${relative}`,
        });

        const expanded = `${homeFolder}/${relative}`;

        const writesExpanded =
          config.allowWrite.join("\n") === `${expanded}\n/${relative}`;

        return (
          writesExpanded &&
          Option.getOrUndefined(config.dir) === expanded &&
          Option.getOrUndefined(config.baseDir) === expanded &&
          config.denyFiles.includes(`${homeFolder}/.ssh`)
        );
      })
  );

  it.effect(
    "keeps the filesystem.denyWrite patterns and expands its ~/ paths",
    Effect.fnUntraced(function* keepsDenyWrite() {
      const denyWrite = [
        ".envrc",
        ".vscode/*.json",
        ".github/work*",
        "~/x",
        "/y",
      ];

      expect(
        (yield* expandedIn("/home", { filesystem: { denyWrite } })).denyWrite
      ).toStrictEqual([
        ".envrc",
        ".vscode/*.json",
        ".github/work*",
        "/home/x",
        "/y",
      ]);
    })
  );

  it.each(["**/.envrc", ".husky/**", "src/**/key.pem", "a/b**"])(
    "refuses ** in the filesystem.denyWrite entry %j and says why",
    (entry) => {
      expect(() =>
        nativeSandbox({ filesystem: { denyWrite: [entry] } })
      ).toThrow(/\*\* is not supported/u);
    }
  );

  it.each(["*/.envrc", "a/*/b", "x*/y", "*/*"])(
    "refuses * in a folder of the filesystem.denyWrite entry %j and says why",
    (entry) => {
      expect(() =>
        nativeSandbox({ filesystem: { denyWrite: [entry] } })
      ).toThrow(/\* works only in the last name/u);
    }
  );

  it.each(["a?b", ".envr?", "?/x", "~/a?"])(
    "refuses ? in the filesystem.denyWrite entry %j and says why",
    (entry) => {
      expect(() =>
        nativeSandbox({ filesystem: { denyWrite: [entry] } })
      ).toThrow(/\? is not supported/u);
    }
  );

  it.each([
    ["../outside", "without empty parts, . or .."],
    ["a//b", "without empty parts, . or .."],
    ["./a", "without empty parts, . or .."],
    ["a/", "without empty parts, . or .."],
    ["/abs/*.env", "* works only in the last name of a pattern relative to"],
    ["~/a?", "? is not supported"],
    ['a"b', "a pattern cannot contain"],
    ["a[b]", "a pattern cannot contain"],
    [String.raw`a\b`, "a pattern cannot contain"],
    ["a\nb", "a pattern cannot contain"],
    ["x".repeat(151), "a pattern has at most 150 characters"],
    ["a\0b", "a path cannot contain a NUL character"],
    ["/a\uD800", "a path must be well-formed Unicode"],
  ])("refuses the filesystem.denyWrite entry %j and says why", (entry, why) => {
    expect(refusalOf({ filesystem: { denyWrite: [entry] } })).toContain(why);
  });

  it("accepts a filesystem.denyWrite pattern of 150 characters", () => {
    const denyWrite = ["x".repeat(150)];

    expect(decoded({ filesystem: { denyWrite } }).denyWrite).toStrictEqual(
      denyWrite
    );
  });

  it.prop(
    "refuses an environment name a shell cannot set in every option that takes one",
    [BadEnvName],
    ([name]) =>
      [
        { passEnv: [name] },
        { scrubEnv: [name] },
        { secrets: { deny: { env: [name] } } },
      ].every((options) =>
        refusalOf(options).includes("an environment variable name has only")
      )
  );

  it("parses the allow-list into the sandbox's policy", () => {
    expect(
      decoded({
        network: { allow: ["api.github.com", "*.npmjs.org", "::1"] },
      }).policy.allow
    ).toStrictEqual([
      Exact({ host: Host.domainNameFromStringUnsafe("api.github.com") }),
      Subdomains({ parent: Host.domainNameFromStringUnsafe("npmjs.org") }),
      Exact({ host: NetAddress.ipv6Loopback }),
    ]);
  });

  it("names every invalid option in one error", () => {
    expect(() =>
      nativeSandbox({
        network: { allow: ["*.*.example.com"] },
        passEnv: ["1BAD"],
      })
    ).toThrow(
      /allow-list entry[\s\S]*environment variable name|environment variable name[\s\S]*allow-list entry/u
    );
  });

  it.each(["all", "All"])(
    "says how to allow every public host when the list has the entry %j",
    (entry) => {
      expect(() =>
        nativeSandbox({ network: { allow: ["example.com", entry] } })
      ).toThrow(/allow: "all"`, without a list/u);
    }
  );

  it.each([
    ["project", "a path must be absolute or start with ~/"],
    ["/a\0b", "a path cannot contain a NUL character"],
    ["/a\uD800", "a path must be well-formed Unicode"],
  ])("refuses the path %j in every option that takes one", (path, why) => {
    expect(() => nativeSandbox({ dir: path })).toThrow(TypeError);

    const refusals = [
      { dir: path },
      { baseDir: path },
      { filesystem: { allowWrite: [path] } },
      { secrets: { deny: { files: [path] } } },
    ].map(refusalOf);

    expect(refusals.filter((refusal) => !refusal.includes(why))).toStrictEqual(
      []
    );
  });

  it("refuses snapshots: true with dir, and takes fork: true with it", () => {
    expect(refusalOf({ dir: "/work", snapshots: true })).toContain(
      "snapshots: true works only without dir"
    );

    expect(
      decoded({ dir: "/work", fork: true, snapshots: false })
    ).toMatchObject({ fork: true, snapshots: false });
  });

  it.each([0, -1, 1.5, 65_536, Number.NaN, Number.POSITIVE_INFINITY])(
    "refuses the port %d in publishPorts",
    (port) => {
      expect(() => nativeSandbox({ publishPorts: [3000, port] })).toThrow(
        TypeError
      );

      expect(refusalOf({ publishPorts: [port] })).toContain(
        "a port is an integer from 1 to 65535"
      );
    }
  );

  it("accepts the lowest and the highest port in publishPorts", () => {
    expect(decoded({ publishPorts: [1, 65_535] }).publishPorts).toStrictEqual([
      1, 65_535,
    ]);
  });

  it("refuses the port of the proxy in publishPorts on Linux, where every command has it", () => {
    expect(refusalOf({ publishPorts: [relayPort] })).toMatch(
      isLinux ? /61080/u : /^accepted$/u
    );
  });

  it("refuses a logger that has no warn function", () => {
    const logger = { warn: () => {} };

    Reflect.deleteProperty(logger, "warn");

    expect(refusalOf({ logger })).toContain("an object with a warn function");
  });

  it("refuses an option it does not know", () => {
    const misspelled = { passEnv: [], secret: { deny: {} } };

    expect(() => nativeSandbox(misspelled)).toThrow(/secret/u);
  });
});
