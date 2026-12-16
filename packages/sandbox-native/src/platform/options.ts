import * as Effect from "effect/Effect";
import { pipe } from "effect/Function";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import * as SchemaIssue from "effect/SchemaIssue";

import type { MaskedHosts } from "../net/masks.ts";
import { allowsHost, parseHostPattern } from "../net/policy.ts";
import type { HostPattern, Policy } from "../net/policy.ts";

export const isRelativePattern = (entry: string) =>
  !entry.startsWith("/") && !entry.startsWith("~/");

export interface SandboxConfig {
  readonly baseDir: Option.Option<string>;
  readonly dir: Option.Option<string>;
  readonly removeOnDestroy: boolean;
  readonly policy: Policy;
  readonly passEnv: readonly string[];
  readonly denyEnv: readonly string[];
  readonly denyFiles: readonly string[];
  readonly mask: MaskedHosts;
  readonly allowWrite: readonly string[];
  readonly denyWrite: readonly string[];
  readonly keychain: boolean;
  readonly localBinding: boolean;
}

const defaultDenyFiles = [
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

const keychainFolder = "~/Library/Keychains";

const EnvName = Schema.String.check(
  Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/u, {
    message: "an environment variable name has only letters, digits and _",
  })
);

const HostPath = Schema.String.check(
  Schema.makeFilter(
    (path) =>
      path.startsWith("/") ||
      path.startsWith("~/") ||
      "a path must be absolute or start with ~/"
  ),
  Schema.makeFilter(
    (path) => !path.includes("\0") || "a path cannot contain a NUL character"
  ),
  Schema.makeFilter(
    (path) => path.isWellFormed() || "a path must be well-formed Unicode"
  )
);

const patternLength = 150;

const noQuestionMark =
  "? is not supported: name each file, or use * in the last name";

const patternRules = (pattern: string) => {
  const parts = pattern.split("/");

  if (/["[\\\]\n\r]/u.test(pattern)) {
    return 'a pattern cannot contain ", \\, [, ] or a line break';
  }

  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    return "a pattern names folders below dir or an allowWrite entry, without empty parts, . or ..";
  }

  if (pattern.includes("?")) {
    return noQuestionMark;
  }

  if (pattern.includes("**")) {
    return "** is not supported: * matches within the last name only, so name each folder, as in .github/workflows/*.yml";
  }

  if (parts.slice(0, -1).some((part) => part.includes("*"))) {
    return "* works only in the last name of a pattern, as in .github/workflows/*.yml: a command could move a folder of a new name into place";
  }

  return (
    pattern.length <= patternLength ||
    `a pattern has at most ${patternLength} characters`
  );
};

export const DenyWriteEntry = Schema.String.check(
  Schema.makeFilter(
    (entry) => !entry.includes("\0") || "a path cannot contain a NUL character"
  ),
  Schema.makeFilter(
    (entry) => entry.isWellFormed() || "a path must be well-formed Unicode"
  ),
  Schema.makeFilter((entry) => {
    if (isRelativePattern(entry)) {
      return patternRules(entry);
    }

    if (entry.includes("?")) {
      return noQuestionMark;
    }

    return (
      !entry.includes("*") ||
      "* works only in the last name of a pattern relative to dir and the allowWrite entries"
    );
  })
);

const HostPatternType = Schema.declare((input): input is HostPattern =>
  Predicate.hasProperty(input, "_tag")
);

const AllowEntry = Schema.String.pipe(
  Schema.decodeTo(HostPatternType, {
    decode: SchemaGetter.transformEffect((entry: string, options) =>
      Result.match(parseHostPattern(entry), {
        onFailure: ({ reason }) =>
          Effect.fail(
            new SchemaIssue.InvalidValue(
              {
                message: `invalid allow-list entry ${JSON.stringify(entry)}: ${reason}`,
              },
              entry,
              options
            )
          ),
        onSuccess: Effect.succeed,
      })
    ),
    encode: SchemaGetter.forbidden(() => "allow-list entries are not encoded"),
  })
);

const MaskedHost = AllowEntry.check(
  Schema.makeFilter(
    (pattern) =>
      pattern._tag === "Exact" ||
      "a masked secret goes to exact host names, such as api.github.com, not to a wildcard or an address"
  )
);

const list = <S extends Schema.Top>(item: S) =>
  Schema.optionalKey(Schema.Array(item));

export const optionFields = (DenyWrite: typeof DenyWriteEntry) => ({
  filesystem: Schema.optionalKey(
    Schema.Struct({
      allowWrite: list(HostPath),
      denyWrite: list(DenyWrite),
    })
  ),
  network: Schema.optionalKey(
    Schema.Struct({
      allow: list(AllowEntry),
      allowLocalBinding: Schema.optionalKey(Schema.Boolean),
    })
  ),
  passEnv: list(EnvName),
  removeOnDestroy: Schema.optionalKey(Schema.Boolean),
  scrubEnv: list(EnvName),
  secrets: Schema.optionalKey(
    Schema.Struct({
      deny: Schema.optionalKey(
        Schema.Struct({ env: list(EnvName), files: list(HostPath) })
      ),
      mask: Schema.optionalKey(
        Schema.Record(EnvName, Schema.Array(MaskedHost))
      ),
    })
  ),
  baseDir: Schema.optionalKey(HostPath),
  dir: Schema.optionalKey(HostPath),
});

const SharedOptions = Schema.Struct(optionFields(DenyWriteEntry));

interface DecodedOptions extends Readonly<typeof SharedOptions.Type> {
  readonly keychain?: boolean;
}

const withDefaults = ({
  baseDir,
  dir,
  filesystem = {},
  keychain,
  network = {},
  passEnv = [],
  removeOnDestroy = dir === undefined,
  scrubEnv = [],
  secrets = {},
}: DecodedOptions) => {
  const { deny = {}, mask = {} } = secrets;

  return {
    allowWrite: filesystem.allowWrite ?? [],
    denyWrite: filesystem.denyWrite ?? [],
    baseDir: Option.fromUndefinedOr(baseDir),
    denyEnv: [...(deny.env ?? []), ...scrubEnv],
    denyFiles: [
      ...defaultDenyFiles,
      ...(keychain === false ? [keychainFolder] : []),
      ...(deny.files ?? []),
    ],
    dir: Option.fromUndefinedOr(dir),
    mask: pipe(
      mask,
      Record.map((hosts) =>
        hosts.flatMap((host) => (host._tag === "Exact" ? [host.name] : []))
      )
    ),
    policy: { allow: network.allow ?? [] },
    localBinding: network.allowLocalBinding ?? false,
    keychain: keychain === true,
    passEnv: [...passEnv, ...Record.keys(mask)],
    removeOnDestroy,
  } satisfies SandboxConfig;
};

const maskedButNotAllowed = ({ mask, policy }: SandboxConfig) =>
  Record.toEntries(mask).flatMap(([variable, hosts]) =>
    hosts
      .filter((name) => !allowsHost(policy, { _tag: "Name", name }))
      .map(
        (name) =>
          `network.allow does not cover ${JSON.stringify(name)}, which secrets.mask lists for ${variable}`
      )
  );

const invalidOptions = (provider: string, reason: string) =>
  new TypeError(`Invalid ${provider} options:
${reason}`);

export const decodeWith = (
  Options: Schema.Decoder<
    Readonly<typeof SharedOptions.Type> & { readonly keychain?: boolean }
  >,
  provider: string,
  input: Readonly<typeof SharedOptions.Encoded>
) =>
  Schema.decodeUnknownResult(Options)(input, {
    errors: "all",
    onExcessProperty: "error",
  }).pipe(
    Result.mapError(({ message }) => invalidOptions(provider, message)),
    Result.map(withDefaults),
    Result.flatMap((config) => {
      const uncovered = maskedButNotAllowed(config);

      return uncovered.length === 0
        ? Result.succeed(config)
        : Result.fail(invalidOptions(provider, uncovered.join("\n")));
    })
  );

export const expandHome = (config: SandboxConfig, home: string) => {
  const expand = (path: string) =>
    path.startsWith("~/") ? `${home}${path.slice(1)}` : path;

  return {
    ...config,
    allowWrite: config.allowWrite.map(expand),
    denyWrite: config.denyWrite.map(expand),
    baseDir: config.baseDir.pipe(Option.map(expand)),
    denyFiles: config.denyFiles.map(expand),
    dir: config.dir.pipe(Option.map(expand)),
  } satisfies SandboxConfig;
};
