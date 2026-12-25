import * as ByteSize from "effect/ByteSize";
import * as Data from "effect/Data";
import * as Stream from "effect/Stream";

const limit = ByteSize.mebibytes(100);

export class OutputTooLarge extends Data.TaggedError("OutputTooLarge")<{
  readonly limit: ByteSize.ByteSize;
}> {
  override get message() {
    return `the output is larger than the limit of ${ByteSize.format(this.limit, { system: "binary" })}`;
  }
}

export const limitOutput = <E>(output: Stream.Stream<Uint8Array, E>) =>
  Stream.limitBytes<E | OutputTooLarge, never>(output, limit, () =>
    Stream.fail(new OutputTooLarge({ limit }))
  );
