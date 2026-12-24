import type { Logger } from "@tanstack/ai";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as UserDirectories from "effect/persistence/UserDirectories";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import * as SchemaIssue from "effect/SchemaIssue";

import type { BlockedRequest } from "../net/BlockedRequest.ts";
import { parseHostPattern } from "../net/policy/policy.ts";
import type { HostPattern, Policy } from "../net/policy/policy.ts";
import { Port } from "./port.ts";

export const isRelativePattern = (entry: string) =>
  !entry.startsWith("/") && !entry.startsWith("~/");

export interface SandboxConfig {
  readonly baseDir: Option.Option<string>;
  readonly dir: Option.Option<string>;
  readonly removeOnDestroy: boolean;
  readonly policy: Policy;
  readonly publishPorts: readonly number[];
  readonly onBlocked:
    | ((blocked: BlockedRequest) => void | Promise<void>)
    | undefined;
  readonly reportBlocked: boolean;
  readonly logger:
    | {
        readonly warn: (
          ...warning: Parameters<Logger["warn"]>
        ) => void | Promise<void>;
      }
    | undefined;
  readonly passEnv: readonly string[];
  readonly denyEnv: readonly string[];
  readonly denyFiles: readonly string[];
  readonly allowWrite: readonly string[];
  readonly denyWrite: readonly string[];
  readonly keychain: boolean;
  readonly localBinding: boolean;
  readonly trustd: boolean;
  readonly fork: boolean;
  readonly snapshots: boolean;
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

const OnBlockedType = Schema.declare(
  (input): input is NonNullable<SandboxConfig["onBlocked"]> =>
    Predicate.isFunction(input),
  { expected: "a function" }
);

const LoggerType = Schema.declare(
  (input): input is NonNullable<SandboxConfig["logger"]> =>
    Predicate.hasProperty(input, "warn") && Predicate.isFunction(input.warn),
  { expected: "an object with a warn function" }
);

const list = <S extends Schema.Top>(item: S) =>
  Schema.optional(Schema.Array(item));

export const optionFields = (
  DenyWrite: typeof DenyWriteEntry,
  PublishedPort: typeof Port
) => ({
  filesystem: Schema.optional(
    Schema.Struct({
      allowWrite: list(HostPath),
      denyWrite: list(DenyWrite),
    })
  ),
  network: Schema.optional(
    Schema.Struct({
      allow: Schema.optional(
        Schema.Union([Schema.Literal("all"), Schema.Array(AllowEntry)])
      ),
      allowLocalBinding: Schema.optional(Schema.Boolean),
      onBlocked: Schema.optional(OnBlockedType),
      reportBlocked: Schema.optional(Schema.Boolean),
    })
  ),
  passEnv: list(EnvName),
  publishPorts: list(PublishedPort),
  removeOnDestroy: Schema.optional(Schema.Boolean),
  scrubEnv: list(EnvName),
  secrets: Schema.optional(
    Schema.Struct({
      deny: Schema.optional(
        Schema.Struct({ env: list(EnvName), files: list(HostPath) })
      ),
    })
  ),
  baseDir: Schema.optional(HostPath),
  dir: Schema.optional(HostPath),
  fork: Schema.optional(Schema.Boolean),
  snapshots: Schema.optional(Schema.Boolean),
  logger: Schema.optional(LoggerType),
});

const SharedOptions = Schema.Struct(optionFields(DenyWriteEntry, Port));

interface DecodedOptions extends Readonly<typeof SharedOptions.Type> {
  readonly keychain?: boolean | undefined;
  readonly trustd?: boolean | undefined;
}

const withDefaults = ({
  baseDir,
  dir,
  filesystem = {},
  fork = false,
  keychain,
  logger,
  network = {},
  passEnv = [],
  publishPorts = [],
  removeOnDestroy = dir === undefined,
  scrubEnv = [],
  secrets = {},
  snapshots = false,
  trustd = false,
}: DecodedOptions) => {
  const { deny = {} } = secrets;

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
    onBlocked: network.onBlocked,
    reportBlocked: network.reportBlocked ?? false,
    policy: { allow: network.allow ?? [] },
    localBinding: network.allowLocalBinding ?? false,
    keychain: keychain === true,
    logger,
    passEnv,
    publishPorts,
    removeOnDestroy,
    trustd,
    fork,
    snapshots,
  } satisfies SandboxConfig;
};

export const decodeWith = (
  Options: Schema.Decoder<
    Readonly<typeof SharedOptions.Type> & {
      readonly keychain?: boolean | undefined;
      readonly trustd?: boolean | undefined;
    }
  >,
  provider: string,
  input: Readonly<typeof SharedOptions.Encoded>
) =>
  Schema.decodeUnknownResult(Options)(input, {
    errors: "all",
    onExcessProperty: "error",
  }).pipe(
    Result.filterOrFail(
      ({ dir, snapshots }) => dir === undefined || snapshots !== true,
      () => ({
        message:
          "snapshots: true works only without dir: a restored sandbox gets a new workspace, and never writes the one in dir. Leave out dir, and let the workspace of defineSandbox() bring the files",
      })
    ),
    Result.mapError(
      ({ message }) =>
        new TypeError(`Invalid ${provider} options:
${message}`)
    ),
    Result.map(withDefaults)
  );

export const expandPaths = Effect.fnUntraced(function* expand(
  config: SandboxConfig
) {
  const directories = yield* UserDirectories.UserDirectories;
  const path = yield* Path.Path;
  const home = yield* directories.home;

  const inHome = (written: string) =>
    written.startsWith("~/") ? `${home}${written.slice(1)}` : written;

  const folder = (written: string) => path.resolve(inHome(written));

  return {
    ...config,
    allowWrite: config.allowWrite.map(inHome),
    denyWrite: config.denyWrite.map(inHome),
    baseDir: config.baseDir.pipe(Option.map(folder)),
    denyFiles: config.denyFiles.map(inHome),
    dir: config.dir.pipe(Option.map(folder)),
  } satisfies SandboxConfig;
});
