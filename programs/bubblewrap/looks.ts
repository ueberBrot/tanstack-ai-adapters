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

const mostHeld = 256;
const looks = new Map<string, Look>();
const held = new Map<Folder, Map<string, Look>>();
const restShare = 9;
const longestPause = 1000;
let isTrying = false;
let pause = afterRepeats;

const hold = (look: Look, path: string) => {
  const each = held.get(look.folder) ?? new Map<string, Look>();

  if (each.size < mostHeld || each.has(path)) {
    each.set(path, look);
  }

  held.set(look.folder, each);
};

const lookNow = (look: Look, path: string, lookAgain: LookAgain) => {
  const { folder, name } = look;

  if (folder.isClosed === true) {
    held.delete(folder);

    return;
  }

  const now = folders.lookAt(folder, name);

  if (now) {
    held.get(folder)?.delete(path);

    lookAgain(look, path, now);

    lookAtAllHeld(folder, lookAgain);

    tryHeldLater(lookAgain);
  } else {
    hold(look, path);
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

const lookAtAllHeld = (folder: Folder, lookAgain: LookAgain) => {
  const each = held.get(folder) ?? [];

  held.delete(folder);

  for (const [path, look] of each) {
    if (!looks.has(path)) {
      schedule(look, path, lookAgain);
    }
  }
};

const tryHeld = (lookAgain: LookAgain) => {
  for (const each of held.values()) {
    const [first] = each;

    if (first) {
      const [path, look] = first;

      lookNow(look, path, lookAgain);
    }
  }
};

const tryHeldLater = (lookAgain: LookAgain) => {
  if (isTrying || held.size === 0) {
    return;
  }

  isTrying = true;

  setTimeout(() => {
    isTrying = false;

    const start = Date.now();

    tryHeld(lookAgain);

    pause = Math.min(
      longestPause,
      Math.max(afterRepeats, (Date.now() - start) * restShare)
    );
  }, pause);
};

export const lookLater = (
  look: Look,
  lookAgain: (look: Look, path: string, now: Entry) => void
) => {
  if (look.name !== ".") {
    schedule(look, folders.below(look.folder.path, look.name), lookAgain);
  }

  tryHeldLater(lookAgain);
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
