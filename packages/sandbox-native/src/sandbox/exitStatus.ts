import type * as ChildProcess from "effect/process/ChildProcess";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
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

type NumberedSignal = keyof typeof signalNumbersSharedByMacosAndLinux;

const isNumberedSignal = (signal: string): signal is NumberedSignal =>
  Object.hasOwn(signalNumbersSharedByMacosAndLinux, signal);

export const signalWithNumber = (number: number) =>
  Object.keys(signalNumbersSharedByMacosAndLinux)
    .filter(isNumberedSignal)
    .find((signal) => signalNumbersSharedByMacosAndLinux[signal] === number);

export const exitCodeOf = (status: ChildProcessSpawner.ExitStatus) => {
  if (status._tag === "Exited") {
    return Number(status.code);
  }

  return (
    128 +
    (isNumberedSignal(status.signal)
      ? signalNumbersSharedByMacosAndLinux[status.signal]
      : 0)
  );
};

export const collectText = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  Stream.mkString(Stream.decodeText(stream));
