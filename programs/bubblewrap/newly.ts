import { folders } from "./folders.ts";
import type { Entry, Folder } from "./folders.ts";
import type { Look } from "./looks.ts";

const hasOwnNameTurned = (folder: Folder, name: string, now: Entry) => {
  const had = folder.hasNamesake;

  if (name === folder.ownName) {
    folder.hasNamesake = now !== folders.missing;
  }

  return had !== folder.hasNamesake;
};

const isUnseen = ({ folder, name, was }: Look, now: Entry) =>
  was === null && (name !== folder.ownName || now !== folders.missing);

export const isNewly = (look: Look, now: Entry) => {
  const hasTurned = hasOwnNameTurned(look.folder, look.name, now);

  return hasTurned || isUnseen(look, now);
};
