import * as Arr from "effect/Array";
import * as Data from "effect/Data";
import * as Equal from "effect/Equal";
import * as Host from "effect/net/Host";

export class Blocked extends Data.TaggedError("Blocked")<{
  readonly destination: Host.HostPort;
  readonly reason: string;
}> {}

export const reportHost = "tanstack-sandbox.internal";

export const reportPath = "/blocked";

const blockedKept = 20;

export const addBlocked = (list: readonly Blocked[], blocked: Blocked) =>
  Arr.takeRight(
    [
      ...list.filter(
        ({ destination }) => !Equal.equals(destination, blocked.destination)
      ),
      blocked,
    ],
    blockedKept
  );

export const blockedReport = (list: readonly Blocked[]) =>
  Arr.isReadonlyArrayNonEmpty(list)
    ? list
        .map(
          ({ destination, reason }) =>
            `${Host.formatHostPort(destination)} was blocked: ${reason}`
        )
        .join("\n")
    : "The network rules of this sandbox blocked no request.";
