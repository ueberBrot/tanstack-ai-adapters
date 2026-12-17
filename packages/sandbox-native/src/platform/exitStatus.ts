import * as Channel from "effect/Channel";
import * as Option from "effect/Option";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Record from "effect/Record";
import * as Stream from "effect/Stream";

const numberOfSignal: Record.ReadonlyRecord<string, number> =
  process.getBuiltinModule("node:os").constants.signals;

export const signalWithNumber = (number: number) =>
  Record.findFirst(numberOfSignal, (known) => known === number).pipe(
    Option.map(([signal]) => signal),
    Option.getOrUndefined
  );

export const exitCodeOf = (status: ChildProcessSpawner.ExitStatus) => {
  if (status._tag === "Exited") {
    return Number(status.code);
  }

  return (
    128 + Option.getOrElse(Record.get(numberOfSignal, status.signal), () => 0)
  );
};

export const collectText = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(
    Stream.pipeThroughChannel(Channel.decodeText("utf-8", { ignoreBOM: true })),
    Stream.mkString
  );
