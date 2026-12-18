import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as UserDirectories from "effect/persistence/UserDirectories";
import * as Schema from "effect/Schema";

import { RecordJson } from "../platform/record.ts";
import type { SandboxRecord } from "../platform/record.ts";
import { pathOnDisk } from "../workspace/links.ts";

const extension = ".json";

export const stateFolder = Effect.gen(function* state() {
  const fs = yield* FileSystem.FileSystem;
  const directories = yield* UserDirectories.UserDirectories;
  const folder = yield* directories.state("tanstack-ai-sandbox-native");

  yield* fs.makeDirectory(folder, { mode: 0o700, recursive: true });

  return yield* pathOnDisk(folder);
});

const decodeRecord = Schema.decodeUnknownEffect(RecordJson);

const recordIn = Effect.fnUntraced(function* decodeFile(file: string) {
  const fs = yield* FileSystem.FileSystem;

  return yield* fs.readFileString(file).pipe(
    Effect.flatMap((text) => decodeRecord(text, { onExcessProperty: "error" })),
    Effect.option
  );
});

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
  const record = yield* recordIn(yield* fileOf(root));

  return record.pipe(Option.filter(({ root: recorded }) => recorded === root));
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
    (name) => recordIn(path.join(state, name)),
    { concurrency: "unbounded" }
  );

  return Arr.getSomes(records).map(({ root }) => root);
});
