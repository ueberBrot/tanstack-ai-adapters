import { isZero } from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";

const isMadeByBwrap = ({ mode, size, type }: FileSystem.File.Info) =>
  type === "Directory"
    ? mode % 0o1000 === 0o755
    : type === "File" && mode % 0o1000 === 0o444 && isZero(size);

const removeInFolder = `cd -P -- "$1" && [ "$(/bin/pwd -P)" = "$1" ] && exec find "./$2" -maxdepth 0 \\( -type f -size 0 -perm 444 -o -type d \\( -perm 755 -o -perm 2755 \\) \\) -delete`;

const removeMade = Effect.fnUntraced(function* removeWithoutLinks(at: string) {
  const path = yield* Path.Path;

  const handle = yield* ChildProcess.make(
    "/bin/sh",
    ["-c", removeInFolder, "sh", path.dirname(at), path.basename(at)],
    {
      cwd: "/",
      env: { PATH: "/usr/bin:/bin" },
      extendEnv: false,
      stderr: "ignore",
      stdin: "ignore",
      stdout: "ignore",
    }
  );

  yield* handle.exitStatus;
}, Effect.scoped);

export const removeRemade = (at: string) =>
  Effect.acquireRelease(
    FileSystem.FileSystem.use((fs) => fs.lstat(at)).pipe(
      Effect.map(isMadeByBwrap)
    ),
    Effect.fnUntraced(function* removeLeftOver(lookedAlike: boolean) {
      const fs = yield* FileSystem.FileSystem;

      if (!lookedAlike) {
        yield* fs
          .lstat(at)
          .pipe(
            Effect.filterOrFail(isMadeByBwrap),
            Effect.andThen(removeMade(at)),
            Effect.ignore
          );
      }
    })
  );
