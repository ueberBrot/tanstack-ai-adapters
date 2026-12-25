import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as UserDirectories from "effect/persistence/UserDirectories";
import * as Schema from "effect/Schema";

import { RecordJson, recordsFolderName } from "../platform/record.ts";
import type { SandboxRecord } from "../platform/record.ts";
import { RulesRefused } from "../platform/rules.ts";
import { pathOnDisk } from "../workspace/links.ts";
import type { RecordedRoot } from "./plan/input.ts";

const extension = ".json";

export const writtenStateFolder = UserDirectories.UserDirectories.use(
  (directories) => directories.state(recordsFolderName)
);

export const stateFolder = Effect.gen(function* state() {
  const fs = yield* FileSystem.FileSystem;
  const folder = yield* writtenStateFolder;

  yield* fs.makeDirectory(folder, { mode: 0o700, recursive: true });

  return yield* pathOnDisk(folder);
});

const decodeRecord = Schema.decodeUnknownOption(RecordJson);

const RootOfRecord = Schema.fromJsonString(
  Schema.Struct({ root: Schema.String })
);

const decodeRoot = Schema.decodeUnknownEffect(RootOfRecord);

const textIfThere = Effect.fnUntraced(function* readIfThere(file: string) {
  const fs = yield* FileSystem.FileSystem;

  return yield* fs.readFileString(file).pipe(
    Effect.asSome,
    Effect.catchReason("PlatformError", "NotFound", () =>
      Effect.succeed(Option.none<string>())
    )
  );
});

const rootIn = Effect.fnUntraced(
  function* rootOfRecord(record: string) {
    const text = yield* textIfThere(record);

    const decoded = yield* text.pipe(
      Option.map(decodeRoot),
      Effect.transposeOption
    );

    return decoded.pipe(
      Option.map(({ root }) => ({ record, root }) satisfies RecordedRoot)
    );
  },
  (root, file) =>
    root.pipe(
      Effect.mapError(
        ({ message }) =>
          new RulesRefused({
            message: `bubblewrap: the sandbox of the record ${JSON.stringify(file)} cannot be hidden from commands, because the record cannot be read: ${message}. Remove the file when that sandbox is gone`,
          })
      )
    )
);

const fileOf = Effect.fnUntraced(function* recordFile(root: string) {
  const path = yield* Path.Path;

  return path.join(yield* stateFolder, `${path.basename(root)}${extension}`);
});

export const writeRecord = Effect.fnUntraced(function* write(
  record: SandboxRecord
) {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* fileOf(record.root);
  const encoded = yield* Schema.encodeEffect(RecordJson)(record);

  const written = `${file}.new`;

  yield* fs.writeFileString(written, encoded, { mode: 0o600 }).pipe(
    Effect.andThen(fs.rename(written, file)),
    Effect.onError(() => Effect.ignore(fs.remove(written, { force: true })))
  );
});

export const readRecord = Effect.fnUntraced(function* read(root: string) {
  const text = yield* textIfThere(yield* fileOf(root));

  return text.pipe(
    Option.flatMap((json) => decodeRecord(json, { onExcessProperty: "error" })),
    Option.filter(({ root: recorded }) => recorded === root)
  );
});

export const removeRecord = Effect.fnUntraced(function* remove(root: string) {
  const fs = yield* FileSystem.FileSystem;

  yield* fs.remove(yield* fileOf(root), { force: true });
});

export const recordedRoots = Effect.gen(function* everyRoot() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const state = yield* stateFolder;
  const names = yield* fs.readDirectory(state);

  const records = yield* Effect.forEach(
    names.filter((name) => name.endsWith(extension)),
    (name) => rootIn(path.join(state, name)),
    { concurrency: 16 }
  );

  return Arr.getSomes(records);
});
