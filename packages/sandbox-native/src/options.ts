import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import * as SchemaIssue from "effect/SchemaIssue";

import { parseHostPattern } from "./policy.ts";
import type { HostPattern, Policy } from "./policy.ts";
import type { SeatbeltSandboxOptions } from "./seatbelt-options.ts";

/** The validated options with the defaults added. */
export interface SeatbeltConfig {
  readonly baseDir: Option.Option<string>;
  readonly dir: Option.Option<string>;
  readonly removeOnDestroy: boolean;
  readonly policy: Policy;
  readonly passEnv: readonly string[];
  readonly denyEnv: readonly string[];
  readonly denyFiles: readonly string[];
  readonly allowWrite: readonly string[];
}

export const defaultDenyFiles = [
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

const HostPatternType = Schema.declare(
  (input): input is HostPattern =>
    typeof input === "object" && input !== null && "_tag" in input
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

const list = <S extends Schema.Top>(item: S) =>
  Schema.optionalKey(Schema.Array(item));

const Options = Schema.Struct({
  filesystem: Schema.optionalKey(Schema.Struct({ allowWrite: list(HostPath) })),
  network: Schema.optionalKey(Schema.Struct({ allow: list(AllowEntry) })),
  passEnv: list(EnvName),
  removeOnDestroy: Schema.optionalKey(Schema.Boolean),
  scrubEnv: list(EnvName),
  secrets: Schema.optionalKey(
    Schema.Struct({
      deny: Schema.optionalKey(
        Schema.Struct({ env: list(EnvName), files: list(HostPath) })
      ),
    })
  ),
  baseDir: Schema.optionalKey(HostPath),
  dir: Schema.optionalKey(HostPath),
});

const withDefaults = ({
  baseDir,
  dir,
  filesystem = {},
  network = {},
  passEnv = [],
  removeOnDestroy = dir === undefined,
  scrubEnv = [],
  secrets = {},
}: typeof Options.Type) => {
  const { deny = {} } = secrets;

  return {
    allowWrite: filesystem.allowWrite ?? [],
    baseDir: Option.fromUndefinedOr(baseDir),
    denyEnv: [...(deny.env ?? []), ...scrubEnv],
    denyFiles: [...defaultDenyFiles, ...(deny.files ?? [])],
    dir: Option.fromUndefinedOr(dir),
    policy: { allow: network.allow ?? [] },
    passEnv,
    removeOnDestroy,
  } satisfies SeatbeltConfig;
};

/**
 * Validates the options of `seatbeltSandbox()` and adds the defaults.
 *
 * @param input - The options as the caller wrote them.
 * @returns The configuration, or a `TypeError` that names every invalid option.
 */
export const decodeOptions = (input: SeatbeltSandboxOptions) =>
  Schema.decodeUnknownResult(Options)(input, {
    errors: "all",
    onExcessProperty: "error",
  }).pipe(
    Result.mapError(
      ({ message }) =>
        new TypeError(`Invalid seatbeltSandbox() options:
${message}`)
    ),
    Result.map(withDefaults)
  );

/**
 * Replaces a leading `~/` in every path with the home folder.
 *
 * @param config - The validated options.
 * @param home - The home folder.
 * @returns The options with absolute paths.
 */
export const expandHome = (config: SeatbeltConfig, home: string) => {
  const expand = (path: string) =>
    path.startsWith("~/") ? `${home}${path.slice(1)}` : path;

  return {
    ...config,
    allowWrite: config.allowWrite.map(expand),
    baseDir: config.baseDir.pipe(Option.map(expand)),
    denyFiles: config.denyFiles.map(expand),
    dir: config.dir.pipe(Option.map(expand)),
  } satisfies SeatbeltConfig;
};
