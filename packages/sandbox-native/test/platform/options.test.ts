import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { expandHome } from "../../src/platform/options.ts";
import { isLinux, native, nativeSandbox } from "../platform.test-utils.ts";
import type { NativeSandboxOptions } from "../platform.test-utils.ts";

const EnvName = Schema.String.check(
  Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]{0,12}$/u)
);

const Segment = Schema.String.check(Schema.isPattern(/^[a-z0-9._-]{1,8}$/u));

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
        config.denyFiles.join("\n") ===
        [
          ...documentedDenyFiles,
          ...(keychain || isLinux ? [] : ["~/Library/Keychains"]),
          ...paths,
        ].join("\n")
      );
    }
  );

  it.prop(
    "expands ~/ to the home folder and leaves absolute paths alone",
    [Segments, Segments],
    ([home, segments]) => {
      const homeFolder = `/${home.join("/")}`;
      const relative = segments.join("/");

      const config = expandHome(
        decoded({
          filesystem: { allowWrite: [`~/${relative}`, `/${relative}`] },
          baseDir: `~/${relative}`,
          dir: `~/${relative}`,
        }),
        homeFolder
      );

      const expanded = `${homeFolder}/${relative}`;

      const writesExpanded =
        config.allowWrite.join("\n") === `${expanded}\n/${relative}`;

      return (
        writesExpanded &&
        Option.getOrUndefined(config.dir) === expanded &&
        Option.getOrUndefined(config.baseDir) === expanded &&
        config.denyFiles.includes(`${homeFolder}/.ssh`)
      );
    }
  );

  it("keeps the filesystem.denyWrite patterns and expands its ~/ paths", () => {
    const denyWrite = [
      ".envrc",
      ".vscode/*.json",
      ".github/work*",
      "~/x",
      "/y",
    ];

    expect(
      expandHome(decoded({ filesystem: { denyWrite } }), "/home").denyWrite
    ).toStrictEqual([
      ".envrc",
      ".vscode/*.json",
      ".github/work*",
      "/home/x",
      "/y",
    ]);
  });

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
    "../outside",
    "a//b",
    "./a",
    "a/",
    "/abs/*.env",
    "~/a?",
    'a"b',
    "a[b]",
    String.raw`a\b`,
    "a\nb",
    "x".repeat(151),
    "a\0b",
    "/a\uD800",
  ])("refuses the filesystem.denyWrite entry %j", (entry) => {
    expect(
      Result.isFailure(
        native.decodeOptions({ filesystem: { denyWrite: [entry] } })
      )
    ).toBeTruthy();
  });

  it.prop(
    "refuses an environment name a shell cannot set",
    [BadEnvName],
    ([name]) => Result.isFailure(native.decodeOptions({ passEnv: [name] }))
  );

  it("parses the allow-list into the sandbox's policy", () => {
    expect(
      decoded({
        network: { allow: ["api.github.com", "*.npmjs.org", "::1"] },
      }).policy.allow.map(({ _tag }) => _tag)
    ).toStrictEqual(["Exact", "Subdomains", "Address"]);
  });

  it("passes a masked variable on like passEnv, with the hosts that may get it", () => {
    const { mask, passEnv } = decoded({
      network: { allow: ["*.github.com", "github.com"] },
      secrets: { mask: { GH_TOKEN: ["API.github.com", "github.com"] } },
    });

    expect({ mask, passEnv }).toStrictEqual({
      mask: { GH_TOKEN: ["api.github.com", "github.com"] },
      passEnv: ["GH_TOKEN"],
    });
  });

  it.each(["*.example.com", "::1"])(
    "refuses to send a masked secret to %j, which names no single host",
    (host) => {
      expect(() =>
        nativeSandbox({
          network: { allow: [host] },
          secrets: { mask: { KEY: [host] } },
        })
      ).toThrow(/a masked secret goes to exact host names/u);
    }
  );

  it("refuses a masked secret for a host that commands cannot reach, and names both", () => {
    expect(() =>
      nativeSandbox({
        network: { allow: ["*.example.com"] },
        secrets: { mask: { KEY: ["api.example.com", "example.com"] } },
      })
    ).toThrow(
      /network\.allow does not cover "example\.com", which secrets\.mask lists for KEY$/u
    );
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

  it.each(["project", "/a\0b", "/a\uD800"])("refuses the dir %j", (dir) => {
    expect(() => nativeSandbox({ dir })).toThrow(TypeError);
  });

  it("refuses an option it does not know", () => {
    const misspelled = { passEnv: [], secret: { deny: {} } };

    expect(() => nativeSandbox(misspelled)).toThrow(/secret/u);
  });
});
