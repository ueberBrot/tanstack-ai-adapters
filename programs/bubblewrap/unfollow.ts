import { folders } from "./folders.ts";
import type { Folder } from "./folders.ts";
import { unnote } from "./notes.ts";

const unfollow = (folder: Folder) => {
  const closing = [folder];

  while (closing.length > 0) {
    const next = closing.pop();

    if (!next) {
      break;
    }

    next.isClosed = true;

    next.watcher?.close();

    folders.forget(next);

    unnote(next);

    for (const child of next.folders.values()) {
      closing.push(child);
    }
  }
};

export const removeChild = (parent: Folder, name: string) => {
  const known = parent.folders.get(name);

  if (known) {
    unfollow(known);

    parent.folders.delete(name);
  }
};
