import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as NodeRuntime from "@effect/platform-node-shared/NodeRuntime";
import * as Console from "effect/Console";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

const minimumWeeklyDownloads = 100;
const maximumMonthsSinceRelease = 12;

const Dependencies = Schema.optional(
  Schema.Record(Schema.String, Schema.String)
);

const Manifest = Schema.Struct({
  dependencies: Dependencies,
  name: Schema.String,
  peerDependencies: Dependencies,
});

const Installed = Schema.Struct({ version: Schema.String });

const Packument = Schema.Struct({
  "dist-tags": Schema.Struct({ latest: Schema.String }),
  time: Schema.Record(Schema.String, Schema.String),
  versions: Schema.Record(
    Schema.String,
    Schema.Struct({ deprecated: Schema.optional(Schema.String) })
  ),
});

const Downloads = Schema.Struct({ downloads: Schema.Number });

class UnmaintainedDependencies extends Data.TaggedError(
  "UnmaintainedDependencies"
)<{ readonly names: readonly string[] }> {
  override get message() {
    return `Runtime dependencies that break the dependency rule: ${this.names.join(", ")}`;
  }
}

const readJson = <S extends Schema.Decoder<unknown>>(path: string, schema: S) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) => fs.readFileString(path)),
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(schema)))
  );

const fetchJson = <S extends Schema.Decoder<unknown>>(url: string, schema: S) =>
  HttpClient.get(url).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(schema))
  );

interface Facts {
  readonly deprecated: readonly string[];
  readonly downloads: number;
  readonly lastRelease: string;
}

const rules = [
  {
    broken: ({ downloads }: Facts) => downloads < minimumWeeklyDownloads,
    reason: ({ downloads }: Facts) =>
      `fewer than ${minimumWeeklyDownloads} downloads a week (${downloads})`,
  },
  {
    broken: ({ lastRelease }: Facts, releasedAfter: string) =>
      lastRelease < releasedAfter,
    reason: () => `no release in ${maximumMonthsSinceRelease} months`,
  },
  {
    broken: ({ deprecated }: Facts) => deprecated.length > 0,
    reason: ({ deprecated }: Facts) => `deprecated: ${deprecated.join(", ")}`,
  },
];

const dependenciesOf = (directory: string) =>
  readJson(`packages/${directory}/package.json`, Manifest).pipe(
    Effect.map((manifest) =>
      Object.entries({ ...manifest.peerDependencies, ...manifest.dependencies })
        .filter(([, spec]) => !spec.startsWith("workspace:"))
        .map(([name]) => ({ directory, name }))
    )
  );

const installedVersion = ({
  directory,
  name,
}: {
  readonly directory: string;
  readonly name: string;
}) =>
  readJson(
    `packages/${directory}/node_modules/${name}/package.json`,
    Installed
  ).pipe(
    Effect.map(({ version }) => [version]),
    Effect.orElseSucceed(() => [])
  );

const runtimeDependencies = Effect.gen(function* collectDependencies() {
  const fs = yield* FileSystem.FileSystem;
  const directories = yield* fs.readDirectory("packages");
  const found = (yield* Effect.all(directories.map(dependenciesOf))).flat();
  const installed = new Map<string, string[]>();

  for (const dependency of found) {
    installed.set(dependency.name, [
      ...(installed.get(dependency.name) ?? []),
      ...(yield* installedVersion(dependency)),
    ]);
  }

  return [...installed].toSorted(([left], [right]) =>
    left.localeCompare(right)
  );
});

const checkDependency = Effect.fnUntraced(function* checkDependency(
  name: string,
  installed: readonly string[],
  releasedAfter: string
) {
  const packument = yield* fetchJson(
    `https://registry.npmjs.org/${name.replace("/", "%2f")}`,
    Packument
  );

  const { downloads } = yield* fetchJson(
    `https://api.npmjs.org/downloads/point/last-week/${name}`,
    Downloads
  );

  const facts: Facts = {
    downloads,
    deprecated: [packument["dist-tags"].latest, ...installed].filter(
      (version) => packument.versions[version]?.deprecated !== undefined
    ),
    lastRelease:
      Object.keys(packument.versions)
        .map((version) => packument.time[version] ?? "")
        .toSorted()
        .at(-1) ?? "",
  };

  const reasons = rules.flatMap((rule) =>
    rule.broken(facts, releasedAfter) ? [rule.reason(facts)] : []
  );

  return {
    line: [
      `${reasons.length === 0 ? "ok  " : "FAIL"} ${name}:`,
      `${downloads} downloads last week,`,
      `last release ${facts.lastRelease.slice(0, 10)}`,
      ...reasons.map((reason) => `[${reason}]`),
    ].join(" "),
    name,
    reasons,
  };
});

const program = Effect.gen(function* checkDependencies() {
  const now = yield* DateTime.now;

  const releasedAfter = DateTime.formatIso(
    DateTime.subtract(now, { months: maximumMonthsSinceRelease })
  );

  const dependencies = yield* runtimeDependencies;

  const results = yield* Effect.all(
    dependencies.map(([name, installed]) =>
      checkDependency(name, installed, releasedAfter)
    ),
    { concurrency: 4 }
  );

  yield* Console.log(results.map(({ line }) => line).join("\n"));

  const names = results
    .filter(({ reasons }) => reasons.length > 0)
    .map(({ name }) => name);

  if (names.length > 0) {
    yield* new UnmaintainedDependencies({ names });
  }
});

NodeRuntime.runMain(
  program.pipe(
    Effect.provide(Layer.mergeAll(NodeFileSystem.layer, FetchHttpClient.layer))
  )
);
