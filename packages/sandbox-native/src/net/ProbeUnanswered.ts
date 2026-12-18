import * as Data from "effect/Data";

export class ProbeUnanswered extends Data.TaggedError("ProbeUnanswered")<{
  readonly message: string;
}> {}
