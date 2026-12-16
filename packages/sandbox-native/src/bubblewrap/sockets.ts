import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

export const hostSockets = Effect.gen(function* readSocketTable() {
  const fs = yield* FileSystem.FileSystem;

  const table = yield* fs
    .readFileString("/proc/net/unix")
    .pipe(Effect.orElseSucceed(() => ""));

  return new Set(
    table
      .split("\n")
      .map((line) => line.trim().split(/\s+/u).slice(7).join(" "))
      .filter((at) => at.startsWith("/"))
  );
});
