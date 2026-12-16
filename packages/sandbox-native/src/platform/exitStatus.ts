import * as Option from "effect/Option";
import type * as ChildProcess from "effect/process/ChildProcess";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Record from "effect/Record";
import * as Stream from "effect/Stream";

const signalNumbersSharedByMacosAndLinux = {
  SIGABRT: 6,
  SIGALRM: 14,
  SIGFPE: 8,
  SIGHUP: 1,
  SIGILL: 4,
  SIGINT: 2,
  SIGKILL: 9,
  SIGPIPE: 13,
  SIGQUIT: 3,
  SIGSEGV: 11,
  SIGTERM: 15,
  SIGTRAP: 5,
} as const satisfies Partial<Record<ChildProcess.Signal, number>>;

const numberOfSignal: Record.ReadonlyRecord<string, number> =
  signalNumbersSharedByMacosAndLinux;

export const signalWithNumber = (number: number) =>
  Record.findFirst(
    signalNumbersSharedByMacosAndLinux,
    (known) => known === number
  ).pipe(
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
  Stream.mkString(Stream.decodeText(stream));
