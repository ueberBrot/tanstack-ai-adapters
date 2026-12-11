import * as Data from "effect/Data";

const reasonPhrases = {
  400: "Bad Request",
  403: "Forbidden",
  408: "Request Timeout",
  431: "Request Header Fields Too Large",
  502: "Bad Gateway",
} as const;

/** An HTTP status the proxy answers a refused request with. */
export type RefusalStatus = keyof typeof reasonPhrases;

/**
 * Why the proxy refuses a request: 400 for a malformed request, 403 for the
 * sandbox's network policy, 408 and 431 for a request head that is too slow or
 * too large, and 502 when the destination cannot be reached.
 */
export class Refusal extends Data.TaggedError("Refusal")<{
  readonly status: RefusalStatus;
  readonly reason: string;
}> {}

/**
 * Formats the HTTP response that tells the client why its request failed.
 *
 * @param refusal - The refused request.
 * @returns The full response, which closes the connection.
 */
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
