import { folders } from "./folders.ts";
import type { Entry, Folder } from "./folders.ts";
import { needsRecheck } from "./notes.ts";
import { afterRepeats } from "./reports.ts";

export interface Look {
  readonly folder: Folder;
  readonly name: string;
  readonly was: Entry | null;
}

export type Retry = readonly [Folder, string, "detached" | "locked"];

const looks = new Map<string, Look>();

export const lookLater = (
  look: Look,
  lookAgain: (look: Look, path: string) => void
) => {
  const { folder, name } = look;

  if (name === "." || needsRecheck(folder, name)) {
    return;
  }

  const path = folders.below(folder.path, name);

  looks.set(path, look);

  setTimeout(() => {
    if (looks.get(path) === look) {
      looks.delete(path);

      lookAgain(look, path);
    }
  }, afterRepeats);
};

const retries: Retry[] = [];

export const retryLater = (retry: Retry) => {
  retries.push(retry);
};

export const forgetRetries = () => {
  retries.length = 0;
};

const isPending = ([parent, name, reason]: Retry) =>
  parent.isClosed !== true &&
  (reason === "locked" || needsRecheck(parent, name));

export const runRetries = (
  retryOne: (retry: Retry) => void,
  andThen: () => void
) => {
  if (retries.length === 0) {
    return;
  }

  const each = retries.splice(0);

  setTimeout(() => {
    for (const retry of each) {
      if (isPending(retry)) {
        retryOne(retry);
      }
    }

    forgetRetries();

    andThen();
  }, afterRepeats);
};
