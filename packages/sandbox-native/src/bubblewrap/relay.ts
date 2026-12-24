import programs from "../../programs.json" with { type: "json" };
import { relayPort } from "../net/reservedPorts.ts";

export const socketInside = "/run/tanstack-sandbox-proxy";

export const portsSocketInside = "/run/tanstack-sandbox-ports";

export const relayFailure = "bubblewrap: the relay to the proxy did not start";

const startRelay = [
  '[ "$(',
  '(runtime="$1"; relay="$2"; shift 3; cd / && exec /usr/bin/env -i BUN_BE_BUN=1 ELECTRON_RUN_AS_NODE=1 "$runtime" -e "$relay" "$@") </dev/null 5>&- 6<&- &',
  `)" = ok ] || { echo "${relayFailure}" >&2; exit 125; }`,
].join("\n");

export const throughRelay = (
  guard: string,
  started: string,
  command: string,
  hasPublishedPorts: boolean,
  bridgePorts: readonly number[]
) => [
  `${guard}\n${startRelay}\n${started}\nexec /bin/sh -c "$3"`,
  "sh",
  process.execPath,
  programs.relay,
  command,
  socketInside,
  String(relayPort),
  hasPublishedPorts ? portsSocketInside : "",
  ...bridgePorts.map(String),
];
