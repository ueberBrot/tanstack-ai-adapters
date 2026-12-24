import * as Schema from "effect/Schema";

export const Port = Schema.Number.check(
  Schema.makeFilter(
    (port) =>
      (Number.isInteger(port) && port >= 1 && port <= 65_535) ||
      "a port is an integer from 1 to 65535"
  )
);
