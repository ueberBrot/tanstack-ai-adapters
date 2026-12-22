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

type LookAgain = (look: Look, path: string, now: Entry) => void;

const looks = new Map<string, Look>();
const held = new Map<string, Look>();

const lookNow = (look: Look, path: string, lookAgain: LookAgain) => {
  if (look.folder.isClosed === true) {
    return;
  }

  const now = folders.lookAt(look.folder, look.name);

  if (now) {
    lookAgain(look, path, now);

    lookAtHeld(lookAgain);
  } else {
    held.set(path, look);
  }
};

const schedule = (look: Look, path: string, lookAgain: LookAgain) => {
  looks.set(path, look);

  setTimeout(() => {
    if (looks.get(path) === look) {
      looks.delete(path);

      lookNow(look, path, lookAgain);
    }
  }, afterRepeats);
};

const lookAtHeld = (lookAgain: LookAgain) => {
  const each = [...held];

  held.clear();

  for (const [path, look] of each) {
    if (!looks.has(path)) {
      schedule(look, path, lookAgain);
    }
  }
};

export const lookLater = (look: Look, lookAgain: LookAgain) => {
  if (look.name !== ".") {
    schedule(look, folders.below(look.folder.path, look.name), lookAgain);
  }

  lookAtHeld(lookAgain);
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
