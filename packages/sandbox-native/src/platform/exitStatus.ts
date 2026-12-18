import * as Channel from "effect/Channel";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import type * as ChildProcess from "effect/process/ChildProcess";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Record from "effect/Record";
import * as Stream from "effect/Stream";

type Signals = Partial<Record<ChildProcess.Signal, number>>;

const macosSignals = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGILL: 4,
  SIGTRAP: 5,
  SIGABRT: 6,
  SIGIOT: 6,
  SIGEMT: 7,
  SIGBUS: 10,
  SIGFPE: 8,
  SIGKILL: 9,
  SIGUSR1: 30,
  SIGSEGV: 11,
  SIGUSR2: 31,
  SIGPIPE: 13,
  SIGALRM: 14,
  SIGTERM: 15,
  SIGCHLD: 20,
  SIGCONT: 19,
  SIGSTOP: 17,
  SIGTSTP: 18,
  SIGTTIN: 21,
  SIGTTOU: 22,
  SIGURG: 16,
  SIGXCPU: 24,
  SIGXFSZ: 25,
  SIGVTALRM: 26,
  SIGPROF: 27,
  SIGWINCH: 28,
  SIGIO: 23,
  SIGINFO: 29,
  SIGSYS: 12,
} as const satisfies Signals;

const linuxSignals = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGILL: 4,
  SIGTRAP: 5,
  SIGABRT: 6,
  SIGIOT: 6,
  SIGBUS: 7,
  SIGFPE: 8,
  SIGKILL: 9,
  SIGUSR1: 10,
  SIGSEGV: 11,
  SIGUSR2: 12,
  SIGPIPE: 13,
  SIGALRM: 14,
  SIGTERM: 15,
  SIGCHLD: 17,
  SIGSTKFLT: 16,
  SIGCONT: 18,
  SIGSTOP: 19,
  SIGTSTP: 20,
  SIGTTIN: 21,
  SIGTTOU: 22,
  SIGURG: 23,
  SIGXCPU: 24,
  SIGXFSZ: 25,
  SIGVTALRM: 26,
  SIGPROF: 27,
  SIGWINCH: 28,
  SIGIO: 29,
  SIGPOLL: 29,
  SIGPWR: 30,
  SIGSYS: 31,
} as const satisfies Signals;

const isMacos = process.platform === "darwin";

const signals = isMacos ? macosSignals : linuxSignals;

const highestSignal = isMacos ? 31 : 64;

export const signalNumbers: Record.ReadonlyRecord<string, number> = signals;

export const sigterm: number = signals.SIGTERM;

export const sigkill: number = signals.SIGKILL;

export const signalNumberOf = (signal: number | string) =>
  Predicate.isNumber(signal)
    ? Option.liftPredicate(
        signal,
        (number) =>
          Number.isInteger(number) && number >= 0 && number <= highestSignal
      )
    : Record.get(signalNumbers, signal);

export const exitCodeOf = (status: ChildProcessSpawner.ExitStatus) => {
  if (Predicate.isTagged(status, "Exited")) {
    return Number(status.code);
  }

  return (
    128 + Option.getOrElse(Record.get(signalNumbers, status.signal), () => 0)
  );
};

export const collectText = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(
    Stream.pipeThroughChannel(Channel.decodeText("utf-8", { ignoreBOM: true })),
    Stream.mkString
  );
