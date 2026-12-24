import type { ChatMiddlewareContext, StreamChunk } from "@tanstack/ai";
import * as Fn from "effect/Function";

import { blockedRequest } from "./onBlocked.ts";
import type { BlockedListener } from "./onBlocked.ts";

const eventName = "sandbox.network.blocked";

const unsentEvents = 1000;

export type Run = Pick<ChatMiddlewareContext, "emitCustomEvent">;

interface Emitter {
  readonly stop: () => void;
  unsent: number;
}

const emitters = new WeakMap<Run, Emitter>();

const ended: Emitter = { stop: Fn.constVoid, unsent: 0 };

export const startBlockedEvents = (
  run: Run,
  sandboxId: string,
  listeners: Set<BlockedListener>
) => {
  if (emitters.has(run)) {
    return;
  }

  const listener: BlockedListener = (blocked) => {
    if (emitter.unsent < unsentEvents) {
      emitter.unsent += 1;

      run.emitCustomEvent(eventName, blockedRequest(sandboxId, blocked));
    }
  };

  const emitter: Emitter = {
    stop: () => {
      listeners.delete(listener);
    },
    unsent: 0,
  };

  emitters.set(run, emitter);

  listeners.add(listener);
};

export const countSentEvent = (run: Run, chunk: StreamChunk) => {
  const emitter = emitters.get(run);

  if (
    emitter !== undefined &&
    chunk.type === "CUSTOM" &&
    chunk.name === eventName
  ) {
    emitter.unsent = Math.max(0, emitter.unsent - 1);
  }
};

export const stopBlockedEvents = (run: Run) => {
  emitters.get(run)?.stop();

  emitters.set(run, ended);
};
