import type { Child, EventType, Folder } from "./folders.ts";
import type { Notes, Saying } from "./notes.ts";

export const includeKnown = (
  folder: Folder,
  names: Notes,
  whole: EventType
) => {
  for (const name of folder.folders.keys()) {
    if (whole === "rename" || !names.has(name)) {
      names.set(name, whole);
    }
  }
};

export const excludeNew = (
  folder: Folder,
  names: Notes,
  followed: Set<Child>
) => {
  for (const [name, each] of folder.folders) {
    if (!followed.has(each)) {
      names.delete(name);
    }
  }
};

export const leaveUntold = (
  found: Folder | null | undefined,
  saying?: Saying
) => {
  if (found && saying === undefined) {
    found.isUntold = true;
  }
};
