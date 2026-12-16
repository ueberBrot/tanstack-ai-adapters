import * as Data from "effect/Data";

const reasonPhrases = {
  400: "Bad Request",
  403: "Forbidden",
  408: "Request Timeout",
  431: "Request Header Fields Too Large",
  502: "Bad Gateway",
  504: "Gateway Timeout",
} as const;

export type RefusalStatus = keyof typeof reasonPhrases;

export class Refusal extends Data.TaggedError("Refusal")<{
  readonly status: RefusalStatus;
  readonly reason: string;
}> {}

export const refusalResponse = ({ reason, status }: Refusal) => {
  const body = `${reason}\n`;

  return [
    `HTTP/1.1 ${status} ${reasonPhrases[status]}`,
    "Content-Type: text/plain; charset=utf-8",
    `Content-Length: ${new TextEncoder().encode(body).length}`,
    "Connection: close",
    "",
    body,
  ].join("\r\n");
};
