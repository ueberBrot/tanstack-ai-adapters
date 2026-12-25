import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Path from "effect/Path";

import { pathOnDisk } from "../../workspace/links.ts";

export const privateFolders = ["/run", "/tmp"];

const byDepth = Order.mapInput(Order.Number, (path: string) => path.length);

export const programFolders = Effect.fnUntraced(function* foldersOfPath(
  hostPath: string
) {
  const path = yield* Path.Path;

  const program = process.execPath;
  const programFolder = path.dirname(program);

  const shown = [
    ...hostPath
      .split(":")
      .filter(
        (folder) => path.isAbsolute(folder) && !folder.split("/").includes("..")
      )
      .map((folder) => path.resolve(folder)),
    privateFolders.includes(programFolder) ? program : programFolder,
  ].toSorted(byDepth);

  const links = new Map<string, string>();

  for (const at of shown) {
    const real = yield* Effect.option(pathOnDisk(at));

    if (Option.isSome(real)) {
      links.set(at, real.value);
    }
  }

  return links;
});
