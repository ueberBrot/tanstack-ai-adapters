import { isZero } from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

const isMadeByBwrap = ({ mode, size, type }: FileSystem.File.Info) =>
  type === "Directory"
    ? mode % 0o1000 === 0o755
    : type === "File" && mode % 0o1000 === 0o444 && isZero(size);

export const removeRemade = (at: string) =>
  Effect.acquireRelease(
    FileSystem.FileSystem.pipe(
      Effect.flatMap((fs) => fs.lstat(at)),
      Effect.map(isMadeByBwrap)
    ),
    Effect.fnUntraced(function* removeLeftOver(lookedAlike: boolean) {
      const fs = yield* FileSystem.FileSystem;

      if (!lookedAlike) {
        yield* fs.lstat(at).pipe(
          Effect.filterOrFail(isMadeByBwrap),
          Effect.flatMap(({ type }) =>
            fs.remove(type === "Directory" ? `${at}/` : at)
          ),
          Effect.ignore
        );
      }
    })
  );
