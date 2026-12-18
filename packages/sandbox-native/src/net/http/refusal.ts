import * as Data from "effect/Data";
import { identity } from "effect/Function";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpStatus from "effect/http/HttpStatus";
import * as Str from "effect/String";

const reasonPhrase = Str.noCase({ transform: identity });

export class Refusal extends Data.TaggedError("Refusal")<{
  readonly status: HttpStatus.Literal;
  readonly reason: string;
}> {}

export const textResponse = (status: HttpStatus.Literal, answer: string) => {
  const { contentLength, contentType, text } = HttpBody.text(
    `${answer}\n`,
    "text/plain; charset=utf-8"
  );

  return [
    `HTTP/1.1 ${HttpStatus.fromLiteral(status)} ${reasonPhrase(status)}`,
    `Content-Type: ${contentType}`,
    `Content-Length: ${contentLength}`,
    "Connection: close",
    "",
    text,
  ].join("\r\n");
};
